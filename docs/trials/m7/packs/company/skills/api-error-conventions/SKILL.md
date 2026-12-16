---
name: api-error-conventions
description: HTTP の API に応答やエラーを足すとき・変えるときに読む、会社の API の規約（エラーの形・code の名前・README の表）
---

# 会社の API の規約

- エラーは `{"error":{"code":"…","message":"…"}}` の形で返す。`code` は英小文字とアンダースコア（例：`payload_too_large`）
- 新しい状態コードや `code` を足したら、README のエラーの表に 1 行足す
- 新しいエンドポイントは README の API の表に足し、E2E で状態コードと応答の形を確かめる
