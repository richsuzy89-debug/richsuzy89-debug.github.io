/**
 * Банкны орлогын мэйлийг сервер рүү дамжуулах Google Apps Script.
 * Хэрэглэх нь: банкнаасаа орлогын мэдэгдлийг и-мэйлээр авдаг болгосон үед.
 * 1. https://script.google.com → New project → энэ кодыг хуулж тавина.
 * 2. INGEST_KEY, BANK_FROM-оо доор бичнэ.
 * 3. Triggers (цаг дүрс) → Add trigger → forwardBankMails, Time-driven, Every minute.
 */
const API = 'https://shinejil-api.richsuzy89.workers.dev/api/bank/ingest';
const INGEST_KEY = 'ЭНД_INGEST_KEY';
const BANK_FROM = 'ЭНД_БАНКНЫ_ИМЭЙЛ_ХАЯГ';   // жишээ нь noreply@bank.mn
const LABEL = 'shinejil-done';

function forwardBankMails() {
  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  const threads = GmailApp.search('from:(' + BANK_FROM + ') newer_than:2d -label:' + LABEL, 0, 50);
  threads.forEach(function (th) {
    th.getMessages().forEach(function (msg) {
      const text = msg.getSubject() + '\n' + msg.getPlainBody();
      UrlFetchApp.fetch(API, {
        method: 'post', contentType: 'text/plain; charset=utf-8', payload: text.slice(0, 4000),
        headers: { 'X-Ingest-Key': INGEST_KEY }, muteHttpExceptions: true,
      });
    });
    th.addLabel(label);
  });
}
