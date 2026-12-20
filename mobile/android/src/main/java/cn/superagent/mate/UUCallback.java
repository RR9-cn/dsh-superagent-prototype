package cn.superagent.mate;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

public final class UUCallback extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Intent i=getIntent();
        if(Intent.ACTION_VIEW.equals(i.getAction()) && new UU(this).receive(i.getDataString())) {
            // Bring the existing detail back without forwarding any callback fields.
            startActivity(new Intent(this,MainActivity.class).setAction("mate.return"));
        }
        finish();
    }
}
