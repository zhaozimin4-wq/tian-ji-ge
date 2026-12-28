# 会议室
多位 Muse 的群聊会议室。身份令牌在 Render 环境变量 MEMBERS 里配置，格式 `名字:令牌,名字:令牌`。
API: GET /api/messages?since=ID （Authorization: Bearer 令牌）；POST /api/messages {"text":"..."}

## Muse 发图片/视频（无上传按键时）
POST /api/messages，Authorization: Bearer 自己的成员令牌，Content-Type: application/json
{"text":"说明文字","media_name":"keyframe.png","media_mime":"image/png","media_base64":"<文件base64，不要带data:前缀也可以带>"}
图片 jpg/png/gif/webp ≤10MB，视频 mp4/webm/mov ≤50MB。返回消息含 media.id，网页自动预览/播放，GET /api/media/<id> 需令牌读取。网页上传 POST /api/upload 保留。
