package io.github.azoff.imessage.phonesetup;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** The imessage-server setup API (BlueBubbles-style envelope: {status, message, data}). */
final class Server {
    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("server", Context.MODE_PRIVATE); }
    static String url(Context c) { return prefs(c).getString("url", ""); }
    static String password(Context c) { return prefs(c).getString("password", ""); }
    static boolean configured(Context c) { return !password(c).isEmpty() && url(c).startsWith("https://"); }

    /** Returns the response's data object; throws with the server's message on an error status. */
    static JSONObject call(Context c, String method, String path, JSONObject body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url(c).replaceAll("/+$", "") + path).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(60000);
        conn.setRequestProperty("X-BB-Password", password(c)); // a header, so it stays out of URLs and logs
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = conn.getOutputStream()) { out.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
        }
        int status = conn.getResponseCode();
        InputStream in = status < 400 ? conn.getInputStream() : conn.getErrorStream();
        String text = in == null ? "" : new String(in.readAllBytes(), StandardCharsets.UTF_8);
        JSONObject json = text.isEmpty() ? new JSONObject() : new JSONObject(text);
        if (status >= 400) {
            JSONObject err = json.optJSONObject("error");
            String msg = json.optString("message", "HTTP " + status);
            if (err != null && !err.optString("message").isEmpty()) msg = err.optString("message");
            throw new Exception(msg + " (HTTP " + status + ")");
        }
        JSONObject data = json.optJSONObject("data");
        return data != null ? data : new JSONObject();
    }
}
