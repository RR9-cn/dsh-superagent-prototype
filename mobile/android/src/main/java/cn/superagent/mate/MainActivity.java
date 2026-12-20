package cn.superagent.mate;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.util.List;

public final class MainActivity extends Activity {
    private int INK,GRAY,PAPER,LINE,CARD;
    private int[] inks,soft;
    private UU uu;
    private int filter, selected=-1;
    private boolean fromList;
    private Demo demo;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        uu=new UU(this);
        int mode=getResources().getConfiguration().uiMode;
        boolean dark=(mode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                ==android.content.res.Configuration.UI_MODE_NIGHT_YES;
        INK=getColor(R.color.ink);
        GRAY=getColor(R.color.sub);
        PAPER=getColor(R.color.inner);
        CARD=getColor(R.color.card);
        LINE=getColor(R.color.line);
        inks=dark?new int[]{INK,0xffff9a72,0xff87cca0,0xff98b9eb}:Demo.inks;
        soft=dark?new int[]{PAPER,0xff402f29,0xff24392c,0xff293545}:Demo.soft;
        if(!dark) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR |
                View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        if(Build.VERSION.SDK_INT>=33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0,this::back);
        if(state==null) route(getIntent());
        else {
            selected=state.getInt("selected");
            filter=state.getInt("filter");
            fromList=state.getBoolean("list");
        }
    }
    @Override protected void onSaveInstanceState(Bundle b) {
        super.onSaveInstanceState(b);
        b.putInt("selected",selected);
        b.putInt("filter",filter);
        b.putBoolean("list",fromList);
    }
    @Override protected void onResume() { super.onResume(); draw(); }
    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        if("mate.return".equals(i.getAction())) { draw(); return; }
        setIntent(i);
        route(i);
        draw();
    }
    private void route(Intent i) {
        selected=-1;
        fromList=false;
        filter=0;
        if(i.getData()==null || !i.getData().isHierarchical()) return;
        List<String> path=i.getData().getPathSegments();
        if(path.size()==1 && "need".equals(path.get(0))) filter=1;
        if(path.size()==1 && "work".equals(path.get(0))) filter=2;
        if(path.size()==1 && "wait".equals(path.get(0))) filter=3;
        if(path.size()==2 && "item".equals(path.get(0)) && path.get(1).matches("[0-4]"))
            selected=Integer.parseInt(path.get(1));
    }
    @Override public void onBackPressed() { back(); }
    private void back() {
        if(selected>=0 && fromList) { selected=-1; draw(); }
        else finish();
    }
    private int dp(int v) { return Math.round(v*getResources().getDisplayMetrics().density); }
    private void pad(View v,int x,int y) { v.setPadding(dp(x),dp(y),dp(x),dp(y)); }
    private void box(View v,int color,int radius,int border) {
        GradientDrawable bg=new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(radius));
        if(border!=0) bg.setStroke(dp(1),border);
        v.setBackground(bg);
    }
    private LinearLayout group(LinearLayout parent,boolean horizontal) {
        LinearLayout v=new LinearLayout(this);
        v.setOrientation(horizontal?LinearLayout.HORIZONTAL:LinearLayout.VERTICAL);
        if(horizontal) v.setGravity(Gravity.CENTER_VERTICAL);
        if(parent!=null) parent.addView(v,new LinearLayout.LayoutParams(-1,-2));
        return v;
    }
    private TextView label(LinearLayout parent,String s,int size,int color,boolean bold) {
        TextView v=new TextView(this);
        v.setText(s);
        v.setTextSize(size);
        v.setTextColor(color);
        if(bold) v.setTypeface(Typeface.DEFAULT_BOLD);
        v.setLineSpacing(0,1.16f);
        parent.addView(v,new LinearLayout.LayoutParams(-2,-2));
        return v;
    }
    private void grow(View v) { v.setLayoutParams(new LinearLayout.LayoutParams(0,-2,1)); }
    private void gap(LinearLayout parent,int height) { parent.addView(new Space(this),1,dp(height)); }
    private void scene(int n) {
        MateWidget.select(this,n);
        selected=-1;
        filter=0;
        draw();
    }
    private void choose() {
        new AlertDialog.Builder(this).setTitle("模拟数据 · 同步到所有桌面组件")
            .setSingleChoiceItems(Demo.scenes,demo.scene,(dialog,n)->{
                dialog.dismiss();
                scene(n);
            }).show();
    }
    private void draw() {
        demo=MateWidget.read(this);
        Demo.Item item=demo.find(selected);
        if(item==null) selected=-1;
        LinearLayout root=group(null,false);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(CARD);
        LinearLayout bar=group(root,true);
        TextView back=label(bar,"‹",24,INK,false);
        pad(back,20,8);
        back.setContentDescription("返回");
        back.setOnClickListener(v->back());
        TextView title=label(bar,item==null?(filter==0?"全部事项":Demo.filters[filter]):"事项详情",15,INK,true);
        grow(title);
        title.setGravity(Gravity.CENTER);
        ImageView face=new ImageView(this);
        face.setImageResource(R.drawable.mate);
        pad(face,13,13);
        bar.addView(face,dp(50),dp(50));
        face.setContentDescription("切换演示场景");
        face.setOnClickListener(v->choose());
        if(demo.scene==3) {
            TextView notice=label(root,"手机离线 · 以下为 10:26 的记录",13,inks[3],false);
            pad(notice,16,6);
            notice.setBackgroundColor(soft[3]);
            notice.setWidth(getResources().getDisplayMetrics().widthPixels);
        }
        ScrollView scroll=new ScrollView(this);
        root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));
        LinearLayout body=group(null,false);
        scroll.addView(body,new ScrollView.LayoutParams(-1,-2));
        pad(body,16,16);
        if(item==null) {
            scroll.setBackgroundColor(CARD);
            list(body);
        } else detail(root,body,item);
        setContentView(root);
    }
    private void stage(LinearLayout body,Demo.Item m) {
        LinearLayout row=group(body,true);
        TextView tag=label(row,Demo.filters[m.stage],12,inks[m.stage],true);
        Drawable icon=getDrawable(new int[]{0,R.drawable.why,R.drawable.progress,R.drawable.waiting}[m.stage]).mutate();
        icon.setTint(inks[m.stage]);
        tag.setCompoundDrawablesWithIntrinsicBounds(icon,null,null,null);
        tag.setCompoundDrawablePadding(dp(5));
        grow(tag);
        label(row,demo.stamp(),12,GRAY,false);
    }
    private void list(LinearLayout body) {
        LinearLayout row=group(body,true);
        label(row,filter==0?"跟进中 ":Demo.filters[filter]+" ",24,INK,true);
        grow(label(row,""+demo.count(filter),24,0xff90949b,false));
        TextView sync=label(row,demo.stamp(),12,GRAY,false);
        pad(sync,4,12);
        sync.setOnClickListener(v->{
            if(demo.refresh()!=demo.scene) scene(demo.refresh());
            else if(demo.scene==3) sync.setText("离线 · 仍显示缓存");
        });
        gap(body,10);
        LinearLayout tabs=group(body,true);
        for(int i=0;i<4;i++) {
            int f=i;
            TextView t=label(tabs,Demo.filters[i]+" "+demo.count(i),12,i==filter?CARD:GRAY,false);
            grow(t);
            t.setGravity(Gravity.CENTER);
            pad(t,0,8);
            if(i==filter) box(t,INK,6,0);
            t.setOnClickListener(v->{filter=f;draw();});
        }
        gap(body,6);
        for(Demo.Item m:demo.items) {
            if(filter!=0 && filter!=m.stage) continue;
            View divider=new View(this);
            divider.setBackgroundColor(LINE);
            body.addView(divider,-1,dp(1));
            LinearLayout card=group(body,true);
            pad(card,0,14);
            TextView dot=label(card,"●",12,Demo.colors[m.stage],false);
            dot.setContentDescription(Demo.filters[m.stage]);
            dot.setWidth(dp(18));
            LinearLayout copy=group(card,false);
            grow(copy);
            LinearLayout header=group(copy,true);
            grow(label(header,m.title,15,INK,true));
            label(header,m.at,12,GRAY,false);
            gap(copy,4);
            label(copy,m.brief,13,GRAY,false);
            card.setOnClickListener(v->{selected=m.id;fromList=true;draw();});
        }
        if(demo.count(filter)==0) {
            gap(body,42);
            label(body,demo.items.isEmpty()?"暂时没有跟进中的事项":"没有符合条件的事项",15,GRAY,true);
        }
        gap(body,22);
        TextView switcher=label(body,"模拟数据 · "+Demo.scenes[demo.scene]+"　切换场景 ›",13,GRAY,false);
        pad(switcher,12,10);
        box(switcher,soft[0],6,0);
        switcher.setOnClickListener(v->choose());
    }
    private void detail(LinearLayout root,LinearLayout body,Demo.Item m) {
        stage(body,m);
        gap(body,10);
        label(body,m.title,24,INK,true);
        gap(body,8);
        label(body,m.summary,15,GRAY,false).setLineSpacing(dp(4),1);
        gap(body,18);
        LinearLayout next=group(body,false);
        box(next,soft[m.stage],14,0);
        pad(next,16,16);
        label(next,m.stage==1?"等你在电脑上决定":"下一步",13,inks[m.stage],true);
        gap(next,6);
        label(next,m.next,15,INK,false);
        gap(body,22);
        remote(body);
        gap(body,22);
        label(body,"进展时间线",15,INK,true);
        gap(body,16);
        for(int i=0;i<m.events.length;i++) {
            String[] e=m.events[i];
            LinearLayout row=group(body,true);
            row.setGravity(Gravity.TOP);
            LinearLayout rail=group(row,false);
            rail.setLayoutParams(new LinearLayout.LayoutParams(dp(20),-1));
            View dot=new View(this);
            box(dot,i==0?INK:0xffc9c6bf,4,0);
            gap(rail,5);
            rail.addView(dot,dp(7),dp(7));
            if(i<m.events.length-1) {
                View line=new View(this);
                line.setBackgroundColor(LINE);
                line.setTranslationX(dp(3));
                rail.addView(line,dp(1),-1);
            }
            LinearLayout event=group(row,false);
            grow(event);
            LinearLayout source=group(event,true);
            grow(label(source,e[2],12,GRAY,false));
            label(source,e[0],12,GRAY,false);
            gap(event,6);
            label(event,e[1],13,INK,false);
            gap(event,20);
        }
        LinearLayout footer=group(root,true);
        pad(footer,16,16);
        grow(label(footer,"查看全部事项",13,INK,true));
        label(footer,"模拟事项 · 更新于 "+Demo.times[demo.scene],11,GRAY,false);
        footer.setOnClickListener(v->{selected=-1;filter=0;draw();});
    }

    private void action(LinearLayout row,String text,boolean primary,Runnable onTap) {
        TextView button=label(row,text,13,primary?CARD:INK,true);
        grow(button);
        button.setGravity(Gravity.CENTER);
        button.setMinHeight(dp(46));
        button.setFilterTouchesWhenObscured(true);
        box(button,primary?INK:PAPER,6,0);
        button.setOnClickListener(v->onTap.run());
    }
    private void remote(LinearLayout body) {
        boolean bound=uu.bound();
        LinearLayout title=group(body,true);
        grow(label(title,"UU 远程 · "+(bound?"已绑定":"未绑定"),15,INK,true));
        if(bound) {
            TextView forget=label(title,"解绑",13,GRAY,false);
            pad(forget,10,10);
            forget.setOnClickListener(v->new AlertDialog.Builder(this)
                .setMessage("清除本机的电脑绑定？已建立的连接需在 UU 里结束。")
                .setNegativeButton("取消",null)
                .setPositiveButton("解绑",(dialog,which)->{uu.forget();draw();}).show());
        }
        label(body,bound?"小窗和全屏都会发起真实远控。":"先去 UU 选电脑。绑定后再点一次才会连接。",12,GRAY,false);
        gap(body,10);
        LinearLayout buttons=group(body,true);
        if(uu.waiting()) {
            buttons.postDelayed(()->{
                if(buttons.isAttachedToWindow() && !uu.waiting()) draw();
            },uu.remaining()+100);
            action(buttons,"正在等 UU 返回　·　停止等待",false,()->{uu.cancel();draw();});
            return;
        }
        action(buttons,"小窗查看电脑",true,()->uu.launch(bound?"pip":"bind"));
        buttons.addView(new Space(this),dp(8),1);
        action(buttons,"远程接管",false,()->uu.launch(bound?"full":"bind"));
        if(bound) {
            TextView change=label(body,"更换电脑　›",13,GRAY,false);
            pad(change,6,12);
            change.setOnClickListener(v->uu.launch("bind"));
        }
    }
}
