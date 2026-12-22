# «Түрүүлж дар» тоглоомын сервер

Хоёр багийн утас, зурагтыг холбож, хэн түрүүлж дарсныг шийдэж, хэлсэн хариултыг текст болгоно.
Төлбөрийн сервер (`worker/`)-ээс тусдаа тул түүнд нөлөөлөхгүй. Нууц түлхүүр шаардахгүй.

## Суулгах (нэг удаа)

1. https://dash.cloudflare.com → **Workers & Pages → Create application → GitHub** (Import a repository).
2. GitHub-ээ холбож, `richsuzy89-debug.github.io` репог сонгоно.
3. Тохиргоо:
   - Project / Worker name: `shinejil-buzz`
   - Root directory (Path): `buzzer`
   - Build command: хоосон
   - Deploy command: `npx wrangler deploy`
4. **Save and Deploy** дарна. Гарсан `https://shinejil-buzz.<нэр>.workers.dev` хаягийг нээхэд `{"ok":true,"service":"buzzer"}` гэж гарвал болсон.
5. Тэр хаягийг `config.js` дахь `window.BUZZ_API`-д бичихэд тоглоом цэсэнд гарч ирнэ.

Дараа нь `buzzer/` доторх код `main` дээр өөрчлөгдөхөд Cloudflare өөрөө шинэчилнэ.

## Үнэгүй багтаамж (Workers Free)

- Яриа таних: Workers AI өдөрт 10,000 neuron, `whisper-large-v3-turbo` минутдаа 46.63 → өдөрт ойролцоогоор 200 минут яриа.
- Дууссан эсвэл алдаа гарсан үед тоглоом зогсохгүй: утсан дээр 4 сонголт гарч, дарж хариулна.
