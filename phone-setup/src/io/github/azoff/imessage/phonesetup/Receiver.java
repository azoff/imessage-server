package io.github.azoff.imessage.phonesetup;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Catches Apple's phone-number registration reply (REG-RESP), which some carriers send as a hidden data SMS. */
public class Receiver extends BroadcastReceiver {
    static final String TAG = "RegRespCatcher";
    static final String FILE = "last-reg-resp.txt";

    @Override
    public void onReceive(Context context, Intent intent) {
        String found = null;
        try {
            SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
            StringBuilder all = new StringBuilder();
            if (messages != null) for (SmsMessage m : messages) {
                if (m == null) continue;
                byte[] data = m.getUserData();
                if (data != null) all.append(new String(data, StandardCharsets.US_ASCII));
                String body = m.getMessageBody();
                if (body != null) all.append('\n').append(body);
            }
            found = extract(all.toString());
        } catch (Exception e) {
            Log.w(TAG, "could not parse as SMS: " + e);
        }
        if (found == null) {
            // Same fallback OpenBubbles 1.x used: scan the raw PDUs as ASCII.
            Object[] pdus = (Object[]) intent.getSerializableExtra("pdus");
            if (pdus != null) for (Object p : pdus) {
                found = extract(new String((byte[]) p, StandardCharsets.US_ASCII));
                if (found != null) break;
            }
        }
        if (found == null) return;
        Log.i(TAG, "captured " + found);
        try (FileOutputStream out = context.openFileOutput(FILE, Context.MODE_PRIVATE)) {
            out.write(found.getBytes(StandardCharsets.US_ASCII));
        } catch (Exception e) {
            Log.w(TAG, "could not save: " + e);
        }
        if (!Server.configured(context)) { notify(context, "REG-RESP received: tap to copy", found); return; }
        final String response = found;
        final PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                JSONObject data = Server.call(context, "POST", "/api/v1/setup/phone", new JSONObject().put("response", response));
                String state = data.optString("state");
                Log.i(TAG, "server accepted the REG-RESP; state " + state);
                notify(context, "Phone number registered", "The server moved on to: " + state);
                Main.status(context, "Phone number registered. The server is now at: " + state + ". Continue on the setup page.");
            } catch (Exception e) {
                Log.w(TAG, "server rejected the REG-RESP: " + e.getMessage());
                notify(context, "Server didn't take the REG-RESP: tap to copy", response);
                Main.status(context, "The server didn't accept the reply: " + e.getMessage() + "\nYou can copy it below and paste it into the setup page.");
            } finally {
                pending.finish();
            }
        }).start();
    }

    /** "REG-RESP?..." up to the first character that can't be part of it. */
    static String extract(String s) {
        int i = s.indexOf("REG-RESP?");
        if (i < 0) return null;
        int j = i;
        while (j < s.length() && s.charAt(j) >= 0x21 && s.charAt(j) < 0x7f) j++;
        return s.substring(i, j);
    }

    static void notify(Context context, String title, String text) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("regresp", "REG-RESP", NotificationManager.IMPORTANCE_HIGH));
        PendingIntent open = PendingIntent.getActivity(context, 0, new Intent(context, Main.class), PendingIntent.FLAG_IMMUTABLE);
        nm.notify(1, new Notification.Builder(context, "regresp")
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build());
    }
}
