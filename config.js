/* Төлбөрийн серверийн хаяг. Хоосон бол тоглоом үнэгүй нээлттэй ажиллана.
   Cloudflare Worker-оо байршуулсны дараа хаягийг энд бичнэ, жишээ нь:
   window.GAME_API = 'https://shinejil-api.suzy.workers.dev'; */
window.GAME_API = 'https://shinejil-api.richsuzy89.workers.dev';
/* «Түрүүлж дар» тоглоомын серверийн хаяг (buzzer/README.md). Хоосон бол тэр тоглоом цэсэнд харагдахгүй. */
window.BUZZ_API = 'https://shinejil-buzz.richsuzy89.workers.dev';
/* Нэргүй тоолуур: хэдэн төхөөрөмж аль алхамд хүрснийг л тоолно (buzzer/README.md). Нэг төхөөрөмж алхам бүрд нэг удаа.
   Утасны дугаар, код, төхөөрөмжийн дугаар илгээхгүй. */
window.gbHit = function (k) {
  try {
    if (!window.BUZZ_API || location.hostname !== 'richsuzy89-debug.github.io') return;
    var f = 'gb_hit_' + k;
    if (localStorage.getItem(f)) return;
    localStorage.setItem(f, '1');
    fetch(window.BUZZ_API + '/hit/' + k, { method: 'POST', keepalive: true }).catch(function () {});
  } catch (e) {}
};
