package cn.superagent.mate;

import android.app.Activity;
import android.content.*;
import android.net.Uri;
import android.os.SystemClock;
import android.provider.Settings;
import android.security.keystore.*;
import android.util.Base64;
import android.widget.Toast;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;

final class UU {
    private static final String KEY="mate.uu.device";
    private final Activity activity;
    private final SharedPreferences prefs;
    UU(Activity a) {
        activity=a;
        prefs=a.getSharedPreferences("uu",Context.MODE_PRIVATE);
    }
    boolean bound() { return prefs.contains("device"); }
    void forget() {
        toast(prefs.edit().clear().commit()?"已清除本机的电脑绑定":"未能清除绑定，请重试");
    }
    void toast(String s) { Toast.makeText(activity,s,Toast.LENGTH_LONG).show(); }

    private SecretKey key(boolean create) throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if(create && !store.containsAlias(KEY)) {
            KeyGenerator generator=KeyGenerator.getInstance("AES","AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return generator.generateKey();
        }
        return (SecretKey)store.getKey(KEY,null);
    }
    private String seal(String device) throws Exception {
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,key(true));
        return Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"
                +Base64.encodeToString(cipher.doFinal(device.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
    }
    private String device() throws Exception {
        String[] parts=prefs.getString("device","").split(":");
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(false),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));
        return new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
    }
    private int boot() {
        return Settings.Global.getInt(activity.getContentResolver(),Settings.Global.BOOT_COUNT,-1);
    }
    private UUProtocol.Pending pending() {
        return new UUProtocol.Pending(prefs.getString("kind",""),prefs.getString("token",""),prefs.getLong("start",0));
    }
    long remaining() {
        return Math.max(0,UUProtocol.TTL-(SystemClock.elapsedRealtime()-pending().start));
    }
    boolean waiting() {
        return prefs.getInt("boot",-2)==boot() && pending().live(SystemClock.elapsedRealtime());
    }
    private SharedPreferences.Editor clearPending() {
        return prefs.edit().remove("kind").remove("token").remove("start").remove("boot");
    }
    void cancel() {
        clearPending().commit();
        toast("已停止等待。请在 UU 中确认连接状态");
    }
    // Called only by detail buttons. A callback never resumes a requested action.
    void launch(String kind) {
        if(waiting()) { toast("请先处理上一次 UU 请求"); return; }
        String token=UUID.randomUUID().toString();
        String ref=null;
        if(!kind.equals("bind")) {
            try { ref=device(); }
            catch(Exception unavailable) { toast("读不到本机绑定，请解绑后重新选择电脑"); return; }
        }
        Intent intent=new Intent(Intent.ACTION_VIEW,Uri.parse(UUProtocol.request(kind,token,ref)))
                .setPackage(UUProtocol.CLIENT);
        try {
            if(intent.resolveActivity(activity.getPackageManager())==null) throw new ActivityNotFoundException();
            SharedPreferences.Editor edit=clearPending();
            if(!kind.equals("full")) edit.putString("kind",kind).putString("token",token)
                    .putInt("boot",boot()).putLong("start",SystemClock.elapsedRealtime());
            if(!edit.commit()) { toast("无法保存请求，请重试"); return; }
            activity.startActivity(intent);
        } catch(ActivityNotFoundException | SecurityException unavailable) {
            clearPending().commit();
            toast("无法打开 UU 远程，请安装或更新到 4.42.0 及以上版本");
        }
    }
    boolean receive(String url) {
        if(!waiting()) return false;
        UUProtocol.Pending request=pending();
        UUProtocol.Result result=request.accept(url,SystemClock.elapsedRealtime());
        if(result==null || !clearPending().commit()) return false;
        if(result.device!=null) {
            try {
                if(!prefs.edit().putString("device",seal(result.device)).commit()) throw new IllegalStateException();
                toast("已绑定电脑。点小窗或接管才会连接");
            } catch(Exception unavailable) { toast("无法安全保存绑定，请重新绑定"); }
        } else if(result.error==null) toast("已打开 UU 小窗");
        else if(request.kind.equals("pip") && result.error.equals("device_not_found")) {
            prefs.edit().remove("device").commit();
            toast("找不到原电脑，请重新绑定");
        } else toast(message(result.error));
        return true;
    }
    private String message(String code) {
        switch(code) {
            case "user_cancel": return "已取消";
            case "no_device": return "UU 账号下没有可绑定的 Windows 或 Mac 电脑";
            case "busy": return "请先结束 UU 中的其他连接";
            case "device_offline": return "电脑离线，请唤醒后重试";
            case "not_allowed": return "请在电脑上开启允许被控";
            case "pip_unsupported": return "当前无法使用小窗，可手动选择全屏接管";
            case "network_unavailable": return "请检查手机网络后重试";
            case "logout": case "not_logined": return "请先登录 UU 远程";
            case "login_timeout": case "connect_timeout": case "timeout": return "UU 请求超时，请重试";
            case "superseded": return "UU 请求已被替换";
            default: return "UU 请求未完成，请在 UU 中检查后重试";
        }
    }
}
