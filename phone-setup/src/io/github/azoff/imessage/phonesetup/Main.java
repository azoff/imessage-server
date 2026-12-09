package io.github.azoff.imessage.phonesetup;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.telephony.SmsManager;
import android.telephony.TelephonyManager;
import android.text.InputType;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Registers this phone's number with the iMessage server: asks the server for Apple's
 * gateway and the REG-REQ text, texts it from the SIM, and Receiver posts Apple's hidden
 * REG-RESP reply back to the server.
 */
public class Main extends Activity {
    static final String STATUS = "io.github.azoff.imessage.phonesetup.STATUS";
    private TextView status;
    private EditText url, password;
    private LinearLayout copyRow;

    /** Shows a line in the open activity, if any (and keeps it for the next open). */
    static void status(Context c, String line) {
        Server.prefs(c).edit().putString("status", line).apply();
        c.sendBroadcast(new Intent(STATUS).setPackage(c.getPackageName()));
    }

    private final BroadcastReceiver onStatus = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { refresh(); }
    };

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);

        TextView title = new TextView(this);
        title.setText("iMessage phone number setup");
        title.setTextSize(22);
        layout.addView(title);

        url = new EditText(this);
        url.setHint("Server URL, e.g. https://imessage.example.com");
        url.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        url.setText(Server.url(this));
        layout.addView(url);

        password = new EditText(this);
        password.setHint("Server password");
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setText(Server.password(this));
        layout.addView(password);

        Button go = new Button(this);
        go.setText("Register this phone number");
        go.setOnClickListener(v -> register());
        layout.addView(go);

        status = new TextView(this);
        status.setTextSize(16);
        status.setTextIsSelectable(true);
        status.setPadding(0, pad, 0, pad);
        layout.addView(status);

        copyRow = new LinearLayout(this);
        copyRow.setOrientation(LinearLayout.VERTICAL);
        layout.addView(copyRow);

        ScrollView scroll = new ScrollView(this);
        scroll.addView(layout);
        // Edge to edge (Android 15+): keep the content clear of the status bar, cutout and keyboard.
        final int base = pad;
        scroll.setOnApplyWindowInsetsListener((v, insets) -> {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            layout.setPadding(base + bars.left, base + bars.top, base + bars.right, base + bars.bottom);
            return WindowInsets.CONSUMED;
        });
        setContentView(scroll);
    }

    @Override
    protected void onResume() {
        super.onResume();
        registerReceiver(onStatus, new IntentFilter(STATUS), Context.RECEIVER_NOT_EXPORTED);
        refresh();
    }

    @Override
    protected void onPause() {
        super.onPause();
        unregisterReceiver(onStatus);
    }

    private void refresh() {
        status.setText(Server.prefs(this).getString("status",
                "Enter the server URL and password, then tap Register. The app texts Apple from this SIM and sends Apple's reply to the server."));
        copyRow.removeAllViews();
        String last = null;
        try (FileInputStream in = openFileInput(Receiver.FILE)) {
            last = new String(in.readAllBytes(), StandardCharsets.US_ASCII);
        } catch (Exception ignored) { }
        if (last == null) return;
        final String text = last;
        Button copy = new Button(this);
        copy.setText("Copy the last REG-RESP");
        copy.setOnClickListener(v -> {
            getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("REG-RESP", text));
            copy.setText("Copied");
        });
        copyRow.addView(copy);
    }

    private void register() {
        Server.prefs(this).edit()
                .putString("url", url.getText().toString().trim())
                .putString("password", password.getText().toString().trim())
                .apply();
        if (!Server.configured(this)) { status(this, "Enter an https:// server URL and the password."); return; }
        String[] needed = { Manifest.permission.SEND_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.POST_NOTIFICATIONS };
        for (String p : needed) {
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) { requestPermissions(needed, 1); return; }
        }
        status(this, "Asking the server…");
        final String mccmnc = getSystemService(TelephonyManager.class).getSimOperator();
        new Thread(() -> {
            try {
                JSONObject st = Server.call(this, "GET", "/api/v1/setup/status", null);
                String state = st.optString("state");
                if (!"needs-phone".equals(state)) {
                    status(this, "The server isn't waiting for a phone number (it's at: " + state + ").");
                    return;
                }
                if (mccmnc == null || mccmnc.isEmpty()) { status(this, "No SIM carrier found on this phone."); return; }
                JSONObject gw = Server.call(this, "POST", "/api/v1/setup/phone/gateway", new JSONObject().put("mccmnc", mccmnc));
                String gateway = gw.optString("gateway"), request = gw.optString("request");
                if (gateway.isEmpty() || !request.startsWith("REG-REQ?")) { status(this, "The server returned no gateway or request."); return; }
                PendingIntent sent = PendingIntent.getBroadcast(this, 0, new Intent(STATUS).setPackage(getPackageName()), PendingIntent.FLAG_IMMUTABLE);
                getSystemService(SmsManager.class).sendTextMessage(gateway, null, request, sent, null);
                status(this, "Texted Apple from carrier " + mccmnc + ". Waiting for Apple's reply (usually under a minute)…");
            } catch (Exception e) {
                status(this, "Failed: " + e.getMessage());
            }
        }).start();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        for (int r : results) if (r != PackageManager.PERMISSION_GRANTED) { status(this, "The app needs SMS and notification permissions."); return; }
        register();
    }
}
