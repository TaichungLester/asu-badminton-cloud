# 阿蘇羽球｜Cloudflare 球團版

每個球團部署到自己的 Cloudflare 帳號。團主用手機瀏覽器開局，球友掃球局 QR Code 即可用自己的 4G／5G 加入。團主鎖屏或離線時，雲端仍處理報到、候場和換場。

## 一鍵部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FTaichungLester%2Fasu-badminton-cloud)

用自己的 Cloudflare 帳號登入，連接 GitHub 或 GitLab，並設定自己的 `ADMIN_KEY`。部署後收藏系統的 `workers.dev` 網址，以後直接用手機開局。也可在球團版的「掃碼區 → 另開球團」分享一鍵部署 QR Code。每位團主可複製並部署這份程式供自己的羽球團使用。

## 用終端機部署

團主先[註冊自己的 Cloudflare 帳號](https://developers.cloudflare.com/fundamentals/account/create-account/)，完成信箱驗證並使用 Workers Free 方案。在有 Node.js 22.12 以上的電腦解壓縮套件，開啟終端機，切換到放有 `wrangler.jsonc` 的資料夾。

```sh
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_KEY
```

`wrangler login` 會開啟 Cloudflare 授權頁面。用自己的帳號登入並允許授權。部署時會產生專用的 `workers.dev` HTTPS 網址。最後一步請設定自己的 4 位數 PIN 或至少 24 字元的管理密鑰。球友只需掃球局碼，管理密鑰只交給協助管場的人。

用手機開啟部署輸出中的 `workers.dev` 網址，登入、開局並分享 QR Code。初次配置新網址若暫時無法連線，可稍候再開啟。往後直接打開同一網址開局。更換密鑰可重新執行 `npx wrangler secret put ADMIN_KEY`，原登入狀態會失效。

- [Cloudflare 一鍵部署](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- [Durable Objects 免費額度](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## 每次使用

1. 團主登入後按「開局」，設定球局名稱、場地和報到上限。
2. 開啟「掃碼區」並選球局 QR Code。球友可以直接掃碼、選暱稱、等級與頭貼，再加入候場。
3. 本場上場或候場球友可以點「打完了」。確認後倒數 10 秒，原操作者和團主可以撤銷。倒數期間若名單有變，系統取消這次結算。
4. 球局沒有時間上限，由團主按「結束球局」。瀏覽器會將出席、場次、勝負與操作紀錄存入此裝置。從「戰績備份」查看或下載 JSON，也可在另一支手機上匯入。儲存失敗時可在同一個選單重試。
5. 已結束球局在雲端保留七天供重新存檔，期限到後清除雲端的球局紀錄。若在保留期間更正勝負，請再按一次「重新同步戰績」。團主換手機或清除網站資料前，請保留 JSON 備份。

每份部署同一時間可開一局。這版提供看板上場提醒，鎖屏推播和邀約通訊錄仍由原版提供。

## 回報問題或提出建議

球友可在頁面下方選「問題回報／改善建議」。送出後會取得回報編號。團主在「回報管理」查看內容，可標為待處理、處理中或已完成。回報只存於這個部署的球團，阿蘇專案的通用問題可以另到 [公開 GitHub Issues](https://github.com/TaichungLester/asu-badminton-cloud/issues) 提出。

## 本機開發

將 `.dev.vars.example` 複製為 `.dev.vars`，填入只用於開發的管理密鑰，再執行 `npm run dev`。資料存於 Wrangler 的本機開發環境。執行 `npx wrangler deploy --dry-run` 可檢查部署打包。

## 與自架版的關係

本專案衍生自團主自用的自架版（Node.js，未公開）。`public/` 下的球場圖、Q 版人物圖、`ocean.css` 與 `pixel-court.css` 兩邊保持一致，修改時請一併同步到自架版。部署程式必須留在本 repo 根目錄，一鍵部署按鈕與 `public/deploy-qr.svg` 都指向這個網址。
