package cn.superagent.mate;

import android.app.PendingIntent;
import android.appwidget.*;
import android.content.*;
import android.net.Uri;
import android.view.View;
import android.widget.RemoteViews;
import android.text.*;
import android.text.style.ForegroundColorSpan;

public abstract class MateWidget extends AppWidgetProvider {
    public static final class Large extends MateWidget {}
    public static final class Small extends MateWidget {}
    public static final class Upgrade extends BroadcastReceiver {
        public void onReceive(Context c,Intent i) {
            if(Intent.ACTION_MY_PACKAGE_REPLACED.equals(i.getAction())) select(c,read(c).scene);
        }
    }
    private static final int[] slots={R.id.slot0,R.id.slot1,R.id.slot2,R.id.slot3};
    private static final int FLAGS=PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("mate",Context.MODE_PRIVATE);
    }
    static Demo read(Context c) { return new Demo(prefs(c).getInt("scene",0)); }

    static void select(Context c,int scene) {
        AppWidgetManager manager=AppWidgetManager.getInstance(c);
        // Drop legacy page numbers. UU uses separate private storage.
        prefs(c).edit().clear().putInt("scene",scene).apply();
        for(MateWidget w:new MateWidget[]{new Large(),new Small()})
            w.onUpdate(c,manager,manager.getAppWidgetIds(new ComponentName(c,w.getClass())));
    }

    private static PendingIntent open(Context c,String route) {
        Intent intent=new Intent(c,MainActivity.class).setData(Uri.parse("mate://view/"+route));
        return PendingIntent.getActivity(c,0,intent,FLAGS);
    }
    @Override public void onUpdate(Context c,AppWidgetManager manager,int[] ids) {
        Demo d=read(c);
        boolean small=this instanceof Small;
        RemoteViews v=new RemoteViews(c.getPackageName(),small?R.layout.brief:R.layout.widget);
        v.setTextViewText(R.id.sync,d.stamp());
        v.setOnClickPendingIntent(R.id.heading,open(c,"all"));
        if(small) {
            v.setImageViewResource(R.id.face,d.count(1)>0?R.drawable.wants:d.items.isEmpty()?R.drawable.mate:R.drawable.working);
            SpannableString lead=new SpannableString(d.lead());
            if(d.count(1)>0) lead.setSpan(new ForegroundColorSpan(c.getColor(R.color.orange)),
                    d.lead().indexOf("等你"),lead.length(),Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            v.setTextViewText(R.id.lead,lead);
            v.setOnClickPendingIntent(R.id.lead,open(c,d.items.isEmpty()?"all":"item/"+d.items.get(0).id));
            group(c,v,d,2,R.id.work,R.id.workCount,R.id.workTitle,"work");
            group(c,v,d,3,R.id.waitGroup,R.id.waitCount,R.id.waitTitle,"wait");
        } else {
            v.setTextViewText(R.id.all,"全部 "+d.items.size()+" 件　›");
            v.setTextViewText(R.id.need,d.count(1)+" 件需要你　›");
            v.setViewVisibility(R.id.need,d.count(1)>0?View.VISIBLE:View.GONE);
            v.setViewVisibility(R.id.empty,d.items.isEmpty()?View.VISIBLE:View.GONE);
            v.setOnClickPendingIntent(R.id.all,open(c,"all"));
            v.setOnClickPendingIntent(R.id.need,open(c,"need"));
            v.setOnClickPendingIntent(R.id.empty,open(c,"all"));
            for(int i=0;i<slots.length;i++) {
                int slot=slots[i];
                v.removeAllViews(slot);
                v.setViewVisibility(slot,i<d.visibleRows()?View.VISIBLE:View.GONE);
                if(i>=d.visibleRows()) continue;
                Demo.Item item=d.items.get(i);
                RemoteViews row=new RemoteViews(c.getPackageName(),R.layout.entry);
                row.setTextColor(R.id.dot,Demo.colors[item.stage]);
                row.setTextViewText(R.id.title,item.title);
                row.setTextViewText(R.id.time,item.at);
                row.setTextViewText(R.id.brief,item.brief);
                row.setOnClickPendingIntent(R.id.entry,open(c,"item/"+item.id));
                v.addView(slot,row);
            }
        }
        for(int id:ids) manager.updateAppWidget(id,v);
    }
    private void group(Context c,RemoteViews v,Demo d,int stage,int root,int count,int title,String route) {
        v.setTextViewText(count,d.count(stage)+" 件"+Demo.filters[stage]);
        v.setTextViewText(title,d.example(stage));
        v.setOnClickPendingIntent(root,open(c,route));
    }
}
