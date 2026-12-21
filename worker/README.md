# Төлбөр ба кодын сервер: суулгах заавар

Тоглоом (`index.html`), худалдан авах хуудас (`buy.html`), админ хуудас (`admin.html`) нь GitHub Pages дээр байна.
Энэ хавтасны `worker.js` нь QPay-тэй холбогдож код олгодог жижиг сервер бөгөөд Cloudflare Workers-ийн үнэгүй түвшинд ажиллана.

`config.js` дахь `window.GAME_API` хоосон байхад тоглоом үнэгүй, түгжээгүй ажиллана. Хаяг бичсэн даруйд зурагт дээр код асууж эхэлнэ.

## 1. Cloudflare дээр серверээ байршуулах (≈15 минут, QPay гэрээ шаардлагагүй)

1. https://dash.cloudflare.com/sign-up дээр үнэгүй бүртгэл нээнэ.
2. **Storage & Databases → KV → Create** дарж `shinejil-db` нэртэй KV үүсгэнэ.
3. **Workers & Pages → Create → Start with Hello World** сонгож нэрийг `shinejil-api` болгоод **Deploy** дарна.
4. **Edit code** дарж доторх кодыг бүгдийг устгаад `worker.js` файлын агуулгыг хуулж тавиад **Deploy** дарна.
5. Worker-ийн **Settings → Bindings → Add → KV namespace**: Variable name `DB`, namespace `shinejil-db`.
6. **Settings → Variables and Secrets** дээр нэмнэ:

   | Нэр | Төрөл | Утга |
   |---|---|---|
   | `MODE` | Text | `mock` (эхлээд туршилт) |
   | `PRICE` | Text | `9900` |
   | `ALLOWED_ORIGIN` | Text | `https://richsuzy89-debug.github.io` |
   | `ADMIN_KEY` | Secret | өөрөө зохиосон урт нууц үг |
   | `CALLBACK_SECRET` | Secret | өөр нэг санамсаргүй урт үг |

7. Worker-ийн хаяг (жишээ нь `https://shinejil-api.<нэр>.workers.dev`)-ийг Claude-д өгөхөд `config.js`-д бичээд байршуулна.

`MODE=mock` үед жинхэнэ мөнгө татагдахгүй: худалдан авах хуудсан дээр «Туршилт: төлбөр орсон мэт болгох» товч гарна. Ингэж бүх урсгалыг (код авах → зурагтанд оруулах) өөрийн зурагтан дээр туршина.

## 2. QPay merchant гэрээ (Suzy хийнэ)

1. QPay-тэй (https://qpay.mn) холбогдож **merchant (худалдаа эрхлэгч) гэрээ, API v2 холболт** хүснэ. Хувь хүн эсвэл ХХК-аар гэрээ хийх нөхцөл, шимтгэл, и-баримтыг тодруулна.
2. QPay-ээс дараах 3 утгыг авна: **username (client_id)**, **password (client_secret)**, **invoice_code**. Эхлээд **sandbox (туршилтын)** эрх, дараа нь **production** эрх.
3. Cloudflare → Worker → Settings → Variables and Secrets дээр Secret болгож оруулна: `QPAY_USERNAME`, `QPAY_PASSWORD`, `QPAY_INVOICE_CODE`.
4. `MODE`-г `sandbox` болгоод нэг захиалга туршина. Ажиллавал `live` болгоно. Ингээд л жинхэнэ худалдаа эхэлнэ.

Нууц утгуудыг чат, GitHub, файлд бүү бичээрэй. Зөвхөн Cloudflare-ийн Secret талбарт оруулна.

## 3. QPay гэрээ гарахаас өмнө зарах

`admin.html` хуудсыг нээж `ADMIN_KEY`-ээ оруулаад **Код үүсгэх** дарна. Messenger-ээр захиалга аваад дансаар төлбөр авсны дараа энэ кодыг илгээнэ.

## Сервер юу хийдэг вэ

| Хаяг | Үүрэг |
|---|---|
| `POST /api/order` | QPay нэхэмжлэх үүсгэж QR, банкны аппын холбоос буцаана |
| `GET /api/order/:id` | Төлбөр шалгаж, орсон бол 6 оронтой код олгоно |
| `GET/POST /api/qpay/callback` | QPay төлбөр орсныг мэдэгдэнэ |
| `POST /api/pair/new`, `GET /api/pair/:id`, `POST /api/pair/:id/claim` | Зурагт дээрх QR-ийг утсаар уншуулж нээх |
| `POST /api/activate` | Зурагт дээрх кодыг шалгана, нэг код 2 төхөөрөмж |
| `POST /api/admin/code` | Гараар код үүсгэх (`X-Admin-Key`) |
| `GET /api/admin/orders` | Захиалгын жагсаалт (`X-Admin-Key`) |

## Серверийн кодыг шинэчлэх

`worker.js` өөрчлөгдсөн бол Cloudflare → Workers & Pages → `shinejil-api` → **Edit code** дарж, https://raw.githubusercontent.com/richsuzy89-debug/richsuzy89-debug.github.io/main/worker/worker.js -ийн агуулгыг бүгдийг хуулж тавиад **Deploy** дарна. Тохиргоо, KV хэвээр үлдэнэ.

## Дансаар шилжүүлэх горим (MODE=bank)

Худалдан авагч дансанд 9,900₮ шилжүүлж, **гүйлгээний утга дээр утасны дугаараа** бичнэ. Банкны орлогын SMS сервер рүү автоматаар очиход тэр дугаараар тоглоом нээгдэнэ.

1. Cloudflare → Variables and Secrets: `MODE` = `bank`, `BANK_NAME`, `BANK_ACCOUNT`, `BANK_HOLDER` (Text), `INGEST_KEY` (Secret, урт санамсаргүй үг).
2. Утсан дээрээ банкны SMS-ийг дараах хаяг руу дамжуулдаг тохиргоо хийнэ:
   `https://shinejil-api.richsuzy89.workers.dev/api/bank/ingest?key=INGEST_KEY` (POST, SMS-ийн текст body-д).
   - Android: «SMS Forwarder» төрлийн апп, банкны дугаараас ирсэн SMS-ийг webhook руу илгээх дүрэм.
   - iPhone: Shortcuts → Automation → Message (банкнаас) → Get Contents of URL (POST, Message-ийн текст).
   - Банк орлогыг и-мэйлээр илгээдэг бол: `gmail-forwarder.gs`.
3. Таниагүй гүйлгээг `admin.html` дээр «Банкнаас ирсэн мессежүүд» хэсгээс харж, гараар бүртгэнэ.
