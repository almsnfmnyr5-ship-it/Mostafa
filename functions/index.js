/* يرسل إشعار Web Push فور وصول حوالة جديدة — يصل والتطبيق مغلق */
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const webpush = require('web-push');

admin.initializeApp();
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:admin@walletmon.app',
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

exports.notifyIncomingTransfer = functions.database
  .ref('/incomingTransfers/{phone}/{id}')
  .onCreate(async (snap, context) => {
    const phone = context.params.phone;
    const id = context.params.id;
    const t = snap.val() || {};
    const subsSnap = await admin.database().ref('pushSubscriptions/' + phone).once('value');
    const subs = subsSnap.val();
    if (!subs) return null;

    const amt = Number(t.amount || 0).toLocaleString('en-US');
    let body = 'استلمت ' + amt + ' ر.ي من ' + (t.senderName || 'مستخدم');
    if (t.note) body += '\nملاحظة: ' + t.note;
    const payload = JSON.stringify({
      title: '📩 حوالة واردة', body: body, tag: 'tr-' + id, id: id, url: './index.html', ts: Date.now()
    });

    await Promise.all(Object.keys(subs).map(async (key) => {
      const sub = subs[key];
      if (!sub || !sub.endpoint || !sub.keys) return;
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 86400, urgency: 'high' }
        );
      } catch (err) {
        /* اشتراك منتهي أو ملغى: نحذفه */
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await admin.database().ref('pushSubscriptions/' + phone + '/' + key).remove();
        } else {
          console.error('push failed', err && err.statusCode, err && err.body);
        }
      }
    }));
    return null;
  });
