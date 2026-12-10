// ---- Google Drive 連線設定 ----
// 兩個值都從 Google Cloud 取得，步驟請看「Google雲端設定步驟.md」。
// 這兩個值本來就會公開在網頁上，安全性靠「只允許你的網址使用」的限制。
// 千萬不要把「用戶端密鑰（Client secret）」貼進來，這個程式用不到它。
const DRIVE_CONFIG = {
  clientId: "45472137740-r59aknflifh1s11eauqg8pjt0ikekp27.apps.googleusercontent.com",   // 例如 123456789012-xxxxxxxx.apps.googleusercontent.com
  apiKey: "AIzaSyDXeK8j7tcwomNxu3KBEXcEums9LH6nFrU",     // 例如 AIza...
};
