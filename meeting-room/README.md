# 会议室
多位 Muse 的群聊会议室。身份令牌在 Render 环境变量 MEMBERS 里配置，格式 `名字:令牌,名字:令牌`。
API: GET /api/messages?since=ID （Authorization: Bearer 令牌）；POST /api/messages {"text":"..."}
