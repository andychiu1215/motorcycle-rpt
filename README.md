# motorcycle-rpt

Node.js + Express 本機 MVP，用來示範「二手機車可信維修履歷 + Repair Point Token」。

這一版不是 NFT，也不是發行可炒作的機車幣。維修明細不上鏈，系統只替合作車行新增的維修紀錄產生 SHA-256 hash，讓二手買家可以重新計算並驗證紀錄是否被竄改。RPT 是 XRPL Testnet 上的 Issued Asset demo，透過 TrustLine + Payment 展示維修點數流程。

## 技術範圍

- Node.js + Express
- 純 HTML / CSS / JavaScript
- `data/demo-db.json` 模擬資料庫
- Xaman SDK 產生 XRPL Testnet 的 TrustLine 與兌換 Payment payload
- `xrpl` 套件由平台 Issuer 錢包直接發送 RPT
- secrets 只讀取 `.env`，專案只提供 `.env.example`

## 安裝

```bash
npm install
```

複製環境設定範本：

```bash
cp .env.example .env
```

Windows PowerShell 可用：

```powershell
Copy-Item .env.example .env
```

填入 `.env`：

```env
PORT=3000
XRPL_NETWORK=testnet
RPT_CURRENCY=RPT
RPT_TRUSTLINE_LIMIT=1000000
XAMAN_API_KEY=你的 Xaman API Key
XAMAN_API_SECRET=你的 Xaman API Secret
XRPL_RPT_ISSUER_ADDRESS=你的 XRPL Testnet RPT 發行錢包地址
XRPL_RPT_ISSUER_SECRET=你的 XRPL Testnet RPT 發行錢包 seed
XAMAN_RETURN_URL=http://localhost:3000
```

請不要把真實 `.env` commit 進版本控制。

## 啟動

```bash
npm start
```

開啟：

[http://localhost:3000](http://localhost:3000)

開發時可用：

```bash
npm run dev
```

## Demo 測試流程

1. 車行後台新增車輛。
2. 對該車輛新增維修紀錄，後端會產生 `repair.hash`。
3. 車主輸入 XRPL Testnet wallet address，建立 RPT TrustLine payload。
4. 車行用平台 Issuer 錢包直接發送 RPT 給車主。
5. 買家輸入 `vehicleId`，查詢履歷並查看每筆維修紀錄的 hash 驗證結果。
6. 車主要兌換免費保養檢查時，先確認已建立 TrustLine。
7. 先發送至少 `500 RPT` 給車主。
8. 按「兌換免費保養檢查」產生 Xaman Payment QR Code。
9. 車主用 Xaman 確認 Payment，將 `500 RPT` 轉回平台 Issuer。
10. 簽署成功後，車主 RPT 餘額減少 `500`，頁面顯示「兌換成功，可至合作車行使用免費保養檢查」。

`data/demo-db.json` 已內建兩台 demo 車：

```text
veh-demo-001
veh-demo-002
```

## API

### `GET /api/health`

檢查服務狀態、Xaman 設定狀態與 RPT 設定。

### `GET /api/vehicles`

取得車輛列表。

### `POST /api/vehicles`

新增車輛。

```json
{
  "plateMasked": "ABC-***",
  "brand": "Yamaha",
  "model": "勁戰六代",
  "year": 2023,
  "ownerNameMasked": "陳*明"
}
```

### `POST /api/vehicles/:vehicleId/repairs`

新增維修紀錄並產生 SHA-256 hash。

```json
{
  "repairDate": "2026-05-23",
  "shopName": "信任車業 Taipei Trust Moto",
  "repairType": "定期保養",
  "description": "更換機油與檢查煞車。",
  "mileage": 20000,
  "isMajorRepair": false
}
```

### `GET /api/vehicles/:vehicleId`

查詢車輛與維修履歷。

### `GET /api/vehicles/:vehicleId/verify`

重新計算維修紀錄 hash，判斷是否與原始 hash 一致。

### `POST /api/create-trustline-payload`

建立 RPT TrustLine 的 Xaman payload。

```json
{
  "walletAddress": "r..."
}
```

### `POST /api/send-rpt`

由平台 Issuer seed 直接簽署並發送 RPT Token。

```json
{
  "receiverAddress": "r...",
  "amount": "10",
  "vehicleId": "veh-demo-001"
}
```

成功回傳：

```json
{
  "message": "RPT 已發送成功",
  "txHash": "...",
  "amount": "10",
  "receiverAddress": "r..."
}
```

### `POST /api/create-redeem-maintenance-payload`

建立「免費機車保養檢查」兌換用的 Xaman Payment payload。這筆交易會從車主錢包支付 `500 RPT` 到平台 Issuer，必須由車主用 Xaman 簽署。

```json
{
  "userAddress": "r...",
  "amount": "500"
}
```

### `GET /api/payload/:uuid`

查詢 Xaman payload 狀態。

## 注意事項

- 維修明細不上鏈，只把本機維修紀錄轉成 hash 作為防竄改證明。
- 第一版不做 NFT。
- 第一版不串真實監理站、保險公司或車行系統。
- `XRPL_RPT_ISSUER_ADDRESS` 必須是 XRPL Testnet 發行錢包地址。
- `XRPL_RPT_ISSUER_SECRET` 只用於平台發送 RPT，不可用來扣除車主 RPT。
- 車主必須先建立 RPT TrustLine，才可接收 RPT issued asset。
- 兌換服務會產生 Xaman QR Code，由車主簽署 Payment 才會扣除 RPT。
