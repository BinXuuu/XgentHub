// 给 <img> 用：和别的请求一起取，不排在最后。
//
// 浏览器估计网速慢的时候，只要有三个请求还没结束（实时推送的连接一直开着，也算），就先不取图片。
// 刚打开页面时正在查各账号的用量，有的要近 10 秒，图片等它们查完才出来，一直是空白的。
// React 18 还不认识 fetchPriority，所以用小写、展开着写：<img {...LOAD_NOW} src=… />
export const LOAD_NOW = { fetchpriority: "high" };
