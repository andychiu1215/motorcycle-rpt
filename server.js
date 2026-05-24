require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const express = require('express');
const xrpl = require('xrpl');
const { XummSdk } = require('xumm-sdk');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = path.join(__dirname, 'data', 'demo-db.json');
const RPT_CURRENCY = process.env.RPT_CURRENCY || 'RPT';
const DEFAULT_TRUSTLINE_LIMIT = process.env.RPT_TRUSTLINE_LIMIT || '1000000';
const XRPL_TESTNET_URL = 'wss://s.altnet.rippletest.net:51233';
const REDEEM_MAINTENANCE_AMOUNT = '500';
const REDEEM_MAINTENANCE_MEMO = 'motorcycle-rpt:redeem-maintenance';

let xamanSdk;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

function repairCanonicalPayload(repair) {
  return {
    repairId: String(repair.repairId || ''),
    vehicleId: String(repair.vehicleId || ''),
    repairDate: String(repair.repairDate || ''),
    shopName: String(repair.shopName || ''),
    repairType: String(repair.repairType || ''),
    description: String(repair.description || ''),
    mileage: Number(repair.mileage),
    isMajorRepair: Boolean(repair.isMajorRepair),
    createdAt: String(repair.createdAt || '')
  };
}

function calculateRepairHash(repair) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(repairCanonicalPayload(repair)))
    .digest('hex');
}

function createId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeText(value) {
  return String(value || '').trim();
}

function getRequiredFields(body, fields) {
  return fields.filter((field) => normalizeText(body[field]) === '');
}

function assertXrplAddress(address, fieldName = 'walletAddress') {
  const value = normalizeText(address);
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(value)) {
    const error = new Error(`${fieldName} must be a valid XRPL classic address.`);
    error.status = 400;
    throw error;
  }
  return value;
}

function createHttpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function assertOwnerWalletAddress(address) {
  try {
    return assertXrplAddress(address, 'receiverAddress');
  } catch (error) {
    throw createHttpError('車主地址無效', 400);
  }
}

function getIssuerWallet() {
  const issuerAddress = assertXrplAddress(process.env.XRPL_RPT_ISSUER_ADDRESS, 'XRPL_RPT_ISSUER_ADDRESS');
  const issuerSecret = normalizeText(process.env.XRPL_RPT_ISSUER_SECRET);

  if (!issuerSecret) {
    throw createHttpError('Issuer Secret 未設定', 503);
  }

  let wallet;
  try {
    wallet = xrpl.Wallet.fromSeed(issuerSecret);
  } catch (error) {
    throw createHttpError('Issuer Secret 格式無效', 400);
  }

  if (wallet.classicAddress !== issuerAddress) {
    throw createHttpError('Issuer Secret 與 Issuer Address 不一致', 400);
  }

  return { issuerAddress, wallet };
}

function getTransactionResult(response) {
  const meta = response && response.result && response.result.meta;

  if (meta && typeof meta === 'object') {
    return meta.TransactionResult;
  }

  return response && response.result && response.result.engine_result;
}

function getTransactionHash(response, signed) {
  return (
    (response && response.result && response.result.hash) ||
    (response && response.result && response.result.tx_json && response.result.tx_json.hash) ||
    signed.hash
  );
}

function normalizeXrplPaymentError(error) {
  const candidates = [
    error.message,
    error.data && error.data.error,
    error.data && error.data.error_message,
    error.result && error.result.engine_result,
    error.result && error.result.engine_result_message
  ].filter(Boolean);
  const text = candidates.join(' ');

  if (/tecNO_LINE|tecPATH_DRY|trustline|trust line/i.test(text)) {
    return createHttpError('請先建立 TrustLine', 400);
  }

  if (/invalid.*address|classic address/i.test(text)) {
    return createHttpError('車主地址無效', 400);
  }

  if (/seed|family seed/i.test(text)) {
    return createHttpError('Issuer Secret 格式無效', 400);
  }

  return createHttpError(text || 'RPT 發送失敗', error.status || 502);
}

function getXamanSdk() {
  const apiKey = process.env.XAMAN_API_KEY;
  const apiSecret = process.env.XAMAN_API_SECRET;

  if (!apiKey || !apiSecret) {
    const error = new Error('Xaman API credentials are not configured. Copy .env.example to .env and set XAMAN_API_KEY and XAMAN_API_SECRET.');
    error.status = 503;
    throw error;
  }

  if (!xamanSdk) {
    xamanSdk = new XummSdk(apiKey, apiSecret);
  }

  return xamanSdk;
}

async function readDb() {
  const raw = await fs.readFile(DB_PATH, 'utf8');
  let db;

  try {
    db = JSON.parse(raw);
  } catch (error) {
    const parseError = new Error('data/demo-db.json is not valid JSON. Keep the file valid JSON, then use hash verification to detect changed repair content.');
    parseError.status = 422;
    parseError.code = 'DEMO_DB_INVALID_JSON';
    parseError.cause = error;
    throw parseError;
  }

  return {
    vehicles: Array.isArray(db.vehicles) ? db.vehicles : [],
    repairs: Array.isArray(db.repairs) ? db.repairs : []
  };
}

async function writeDb(db) {
  await fs.mkdir(path.dirname(DB_PATH), { recursive: true });
  await fs.writeFile(DB_PATH, `${JSON.stringify(db, null, 2)}\n`, 'utf8');
}

function findVehicleOrThrow(db, vehicleId) {
  const vehicle = db.vehicles.find((item) => item.vehicleId === vehicleId);

  if (!vehicle) {
    const error = new Error(`Vehicle ${vehicleId} was not found.`);
    error.status = 404;
    throw error;
  }

  return vehicle;
}

function getVehicleWithRepairs(db, vehicleId) {
  const vehicle = findVehicleOrThrow(db, vehicleId);
  const repairs = db.repairs.filter((repair) => repair.vehicleId === vehicleId);
  return { ...vehicle, repairs };
}

function verifyRepair(repair) {
  const storedHash = normalizeText(repair.hash);
  let recalculatedHash = '';
  let calculationError = null;

  try {
    recalculatedHash = calculateRepairHash(repair);
  } catch (error) {
    calculationError = 'Repair hash could not be recalculated.';
  }

  const valid = Boolean(storedHash && recalculatedHash && storedHash === recalculatedHash && !calculationError);

  return {
    repairId: String(repair.repairId || ''),
    vehicleId: String(repair.vehicleId || ''),
    valid,
    storedHash,
    recalculatedHash,
    originalHash: storedHash,
    verified: valid,
    error: calculationError
  };
}

function buildPayloadResponse(payload) {
  if (!payload) {
    return null;
  }

  const uuid = payload.uuid || (payload.meta && payload.meta.uuid) || (payload.payload && payload.payload.uuid);
  const resolved = payload.resolved ?? (payload.meta && payload.meta.resolved);
  const signed = payload.signed ?? (payload.meta && payload.meta.signed);
  const txid = payload.txid || (payload.response && payload.response.txid);
  const transactionStatus = signed === true
    ? 'signed'
    : signed === false && resolved
      ? 'rejected'
      : 'pending';

  return {
    uuid,
    next: payload.next,
    refs: payload.refs,
    pushed: payload.pushed,
    resolved,
    signed,
    txid,
    transactionStatus,
    raw: payload
  };
}

function optionalReturnUrl() {
  if (!process.env.XAMAN_RETURN_URL) {
    return undefined;
  }

  return {
    app: process.env.XAMAN_RETURN_URL,
    web: process.env.XAMAN_RETURN_URL
  };
}

function xamanPayloadOptions() {
  const options = { submit: true };
  const returnUrl = optionalReturnUrl();

  if (returnUrl) {
    options.return_url = returnUrl;
  }

  return options;
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'motorcycle-rpt',
    xrplNetwork: process.env.XRPL_NETWORK || 'testnet',
    rptCurrency: RPT_CURRENCY,
    xamanConfigured: Boolean(process.env.XAMAN_API_KEY && process.env.XAMAN_API_SECRET),
    issuerConfigured: Boolean(process.env.XRPL_RPT_ISSUER_ADDRESS),
    issuerSecretConfigured: Boolean(process.env.XRPL_RPT_ISSUER_SECRET)
  });
});

app.get('/api/vehicles', async (req, res, next) => {
  try {
    const db = await readDb();
    res.json({
      vehicles: db.vehicles.map((vehicle) => ({
        ...vehicle,
        repairCount: db.repairs.filter((repair) => repair.vehicleId === vehicle.vehicleId).length
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/vehicles', async (req, res, next) => {
  try {
    const missingFields = getRequiredFields(req.body, ['plateMasked', 'brand', 'model', 'year', 'ownerNameMasked']);
    if (missingFields.length) {
      return res.status(400).json({ error: `Missing required fields: ${missingFields.join(', ')}` });
    }

    const year = Number(req.body.year);
    if (!Number.isInteger(year) || year < 1900 || year > new Date().getFullYear() + 1) {
      return res.status(400).json({ error: 'year must be a valid vehicle year.' });
    }

    const db = await readDb();
    const vehicle = {
      vehicleId: createId('veh'),
      plateMasked: normalizeText(req.body.plateMasked),
      brand: normalizeText(req.body.brand),
      model: normalizeText(req.body.model),
      year,
      ownerNameMasked: normalizeText(req.body.ownerNameMasked),
      createdAt: new Date().toISOString()
    };

    db.vehicles.unshift(vehicle);
    await writeDb(db);

    res.status(201).json({ vehicle });
  } catch (error) {
    next(error);
  }
});

app.get('/api/vehicles/:vehicleId/verify', async (req, res, next) => {
  try {
    let db;

    try {
      db = await readDb();
    } catch (error) {
      if (error.code === 'DEMO_DB_INVALID_JSON') {
        return res.json({
          vehicleId: req.params.vehicleId,
          valid: false,
          allValid: false,
          allVerified: false,
          message: '驗證失敗：紀錄可能被修改，且 demo-db.json 目前不是合法 JSON。',
          results: []
        });
      }

      throw error;
    }

    findVehicleOrThrow(db, req.params.vehicleId);

    const results = db.repairs
      .filter((repair) => repair.vehicleId === req.params.vehicleId)
      .map(verifyRepair);

    const valid = results.every((result) => result.valid);

    res.json({
      vehicleId: req.params.vehicleId,
      valid,
      allValid: valid,
      allVerified: valid,
      results
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/vehicles/:vehicleId', async (req, res, next) => {
  try {
    const db = await readDb();
    res.json({ vehicle: getVehicleWithRepairs(db, req.params.vehicleId) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/vehicles/:vehicleId/repairs', async (req, res, next) => {
  try {
    const missingFields = getRequiredFields(req.body, ['repairDate', 'shopName', 'repairType', 'description', 'mileage']);
    if (missingFields.length) {
      return res.status(400).json({ error: `Missing required fields: ${missingFields.join(', ')}` });
    }

    const mileage = Number(req.body.mileage);
    if (!Number.isFinite(mileage) || mileage < 0) {
      return res.status(400).json({ error: 'mileage must be a positive number.' });
    }

    const db = await readDb();
    findVehicleOrThrow(db, req.params.vehicleId);

    const repair = {
      repairId: createId('repair'),
      vehicleId: req.params.vehicleId,
      repairDate: normalizeText(req.body.repairDate),
      shopName: normalizeText(req.body.shopName),
      repairType: normalizeText(req.body.repairType),
      description: normalizeText(req.body.description),
      mileage,
      isMajorRepair: Boolean(req.body.isMajorRepair),
      createdAt: new Date().toISOString()
    };

    repair.hash = calculateRepairHash(repair);
    db.repairs.unshift(repair);
    await writeDb(db);

    res.status(201).json({ repair });
  } catch (error) {
    next(error);
  }
});

app.post('/api/create-trustline-payload', async (req, res, next) => {
  try {
    const sdk = getXamanSdk();
    const walletAddress = assertXrplAddress(req.body.walletAddress);
    const issuer = assertXrplAddress(process.env.XRPL_RPT_ISSUER_ADDRESS, 'XRPL_RPT_ISSUER_ADDRESS');
    const limit = normalizeText(req.body.limit || DEFAULT_TRUSTLINE_LIMIT);

    const payload = await sdk.payload.create({
      txjson: {
        TransactionType: 'TrustSet',
        Account: walletAddress,
        LimitAmount: {
          currency: RPT_CURRENCY,
          issuer,
          value: limit
        }
      },
      options: xamanPayloadOptions(),
      custom_meta: {
        identifier: `rpt-trustline-${Date.now()}`,
        instruction: `Create a ${RPT_CURRENCY} TrustLine on XRPL Testnet.`
      }
    });

    res.status(201).json({ payload: buildPayloadResponse(payload) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/create-redeem-maintenance-payload', async (req, res, next) => {
  try {
    const userAddress = assertOwnerWalletAddress(req.body.userAddress || req.body.walletAddress);
    const issuer = assertXrplAddress(process.env.XRPL_RPT_ISSUER_ADDRESS, 'XRPL_RPT_ISSUER_ADDRESS');
    const amount = normalizeText(req.body.amount || REDEEM_MAINTENANCE_AMOUNT);

    if (amount !== REDEEM_MAINTENANCE_AMOUNT) {
      return res.status(400).json({ error: `amount must be ${REDEEM_MAINTENANCE_AMOUNT} for maintenance redemption.` });
    }

    const sdk = getXamanSdk();
    const payload = await sdk.payload.create({
      txjson: {
        TransactionType: 'Payment',
        Account: userAddress,
        Destination: issuer,
        Amount: {
          currency: RPT_CURRENCY,
          issuer,
          value: REDEEM_MAINTENANCE_AMOUNT
        },
        Memos: [
          {
            Memo: {
              MemoData: Buffer.from(REDEEM_MAINTENANCE_MEMO, 'utf8').toString('hex').toUpperCase()
            }
          }
        ]
      },
      options: xamanPayloadOptions(),
      custom_meta: {
        identifier: `rpt-redeem-maintenance-${Date.now()}`,
        instruction: `Redeem ${REDEEM_MAINTENANCE_AMOUNT} ${RPT_CURRENCY} for free maintenance inspection.`
      }
    });

    res.status(201).json({
      payload: buildPayloadResponse(payload),
      redemption: {
        item: '免費機車保養檢查',
        amount: REDEEM_MAINTENANCE_AMOUNT,
        currency: RPT_CURRENCY
      }
    });
  } catch (error) {
    next(error);
  }
});

async function sendRptPayment(req, res, next) {
  try {
    const receiverAddress = assertOwnerWalletAddress(req.body.receiverAddress || req.body.destinationAddress || req.body.walletAddress);
    const { issuerAddress, wallet } = getIssuerWallet();
    const amount = normalizeText(req.body.amount);

    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'amount must be greater than 0.' });
    }

    const memoText = normalizeText(req.body.memo || `motorcycle-rpt:${req.body.vehicleId || 'demo'}`);
    const client = new xrpl.Client(XRPL_TESTNET_URL);

    try {
      await client.connect();

      const payment = {
        TransactionType: 'Payment',
        Account: wallet.classicAddress,
        Destination: receiverAddress,
        Amount: {
          currency: RPT_CURRENCY,
          issuer: issuerAddress,
          value: amount
        },
        Memos: [
          {
            Memo: {
              MemoData: Buffer.from(memoText, 'utf8').toString('hex').toUpperCase()
            }
          }
        ]
      };
      const prepared = await client.autofill(payment);
      const signed = wallet.sign(prepared);
      const submitResult = await client.submitAndWait(signed.tx_blob);
      const transactionResult = getTransactionResult(submitResult);

      if (transactionResult !== 'tesSUCCESS') {
        throw createHttpError(
          /tecNO_LINE|tecPATH_DRY/i.test(transactionResult || '') ? '請先建立 TrustLine' : `XRPL transaction failed: ${transactionResult || 'unknown result'}`,
          400
        );
      }

      return res.status(201).json({
        message: 'RPT 已發送成功',
        txHash: getTransactionHash(submitResult, signed),
        amount,
        currency: RPT_CURRENCY,
        receiverAddress,
        issuerAddress,
        network: 'testnet',
        result: transactionResult
      });
    } finally {
      if (client.isConnected()) {
        await client.disconnect();
      }
    }
  } catch (error) {
    next(normalizeXrplPaymentError(error));
  }
}

app.post('/api/send-rpt', sendRptPayment);
app.post('/api/create-rpt-payment-payload', sendRptPayment);

app.get('/api/payload/:uuid', async (req, res, next) => {
  try {
    const sdk = getXamanSdk();
    const payload = await sdk.payload.get(req.params.uuid);

    if (!payload) {
      return res.status(404).json({ error: 'Payload was not found.' });
    }

    res.json({ payload: buildPayloadResponse(payload) });
  } catch (error) {
    next(error);
  }
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((error, req, res, next) => {
  const status = error.status || 500;
  const message = status === 500 ? 'Internal server error' : error.message;

  if (status === 500) {
    console.error(error);
  }

  res.status(status).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`motorcycle-rpt is running at http://localhost:${PORT}`);
});
