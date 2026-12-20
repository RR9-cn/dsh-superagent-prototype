package cn.superagent.mate;

import java.util.*;

final class Demo {
    static final String[] scenes = {"当前","有进展","已处理","离线","无事项","5 件"};
    static final String[] times = {"10:26","10:31","10:42","10:26","10:42","10:26"};
    static final String[] filters = {"全部","需要你","推进中","等回复"};
    static final int[] colors = {0xff24272c,0xffe2683c,0xff4c9a6a,0xff5c7ca3};
    static final int[] inks = {0xff24272c,0xffb44a22,0xff2f6e48,0xff3d5a80};
    static final int[] soft = {0xfff3f2ef,0xfffbe6dc,0xffe1f0e6,0xffe4ebf3};

    static final class Item {
        final int id, stage;
        final String title, brief, summary, next, at;
        final String[][] events;
        Item(int id, String stage, String title, String brief, String summary, String next, String[][] events) {
            this.id=id;
            this.stage=Arrays.asList("all","need","work","wait").indexOf(stage);
            this.title=title;
            this.brief=brief;
            this.summary=summary;
            this.next=next;
            this.events=events;
            at=events[0][0];
        }
    }

    private static final Item[] base = {
        new Item(0, "need", "视频切片异常", "视频已生成，等你定修复范围", "两段视频都已切好。上传成功后，进度弹窗仍停在屏幕上，手动关闭后能看到结果。", "先修弹窗自动关闭，还是一起调整失败重试？",
            new String[][] {{"10:18", "已核对两条处理记录，切片均成功。", "SuperAgent"},
                {"10:06", "复现了弹窗停留的问题，切片完成后页面没有自动刷新。", "SuperAgent"},
                {"09:42", "排查了上传记录，两段视频都已上传成功。", "SuperAgent"},
                {"09:36", "上传后一直显示切片中，手动关闭才看到结果。", "钉钉 · 视频项目群 · 小林"}}),
        new Item(1, "work", "官网扫码下载页", "iOS 已通过，还在验证安卓", "二维码已指向新版下载页。iPhone 已验证通过，安卓还剩两款机型待测。", "接下来核对两款安卓手机上的下载和安装流程。",
            new String[][] {{"10:23", "iPhone 扫码后已打开中国区商店。", "SuperAgent"},
                {"10:11", "生产下载地址已更新，原二维码继续使用。", "SuperAgent"},
                {"09:50", "官网扫码后跳到了错误的商店区域。", "钉钉 · 产品群 · 小周"}}),
        new Item(2, "wait", "订单导出超时", "分批导出已跑通，等数据组复核", "五万行订单已分批导出，文件能正常打开。数据组还需要核对总行数。", "等数据组确认是否有漏行或重复。",
            new String[][] {{"10:12", "已将核对结果交给数据组复查。", "SuperAgent"},
                {"09:50", "五万行订单已全部生成文件。", "SuperAgent"},
                {"09:28", "导出大批订单时页面超时。", "钉钉 · 数据组 · 王磊"}}),
        new Item(3, "work", "商户后台登录", "登录已恢复，正在观察稳定性", "测试环境已恢复登录，暂未再次出现跳回首页的情况。", "继续观察会话是否会提前过期。",
            new String[][] {{"10:03", "连续三次登录成功。", "SuperAgent"},
                {"09:41", "已更新测试环境的回调配置。", "SuperAgent"},
                {"09:23", "有商户反馈登录后跳回首页。", "钉钉 · 商户服务群 · 小陈"}})
    };
    private static final Item progress = new Item(0, "work", "视频切片异常", "已定范围，正在验证弹窗自动关闭", "你在电脑上确认了先修弹窗。自动关闭逻辑已调整，正在用两段视频复测。", "验证上传完成后弹窗能自行关闭，失败重试保持原样。",
            new String[][] {{"10:30", "开始复测弹窗自动关闭。", "SuperAgent"},
                {"10:28", "确认先修弹窗，暂不改动失败重试。", "你 · 电脑端"},
                {"10:18", "已核对两条处理记录，切片均成功。", "SuperAgent"},
                {"10:06", "复现了弹窗停留的问题，切片完成后页面没有自动刷新。", "SuperAgent"},
                {"09:42", "排查了上传记录，两段视频都已上传成功。", "SuperAgent"},
                {"09:36", "上传后一直显示切片中，手动关闭才看到结果。", "钉钉 · 视频项目群 · 小林"}});
    private static final Item tested = new Item(1, "work", "官网扫码下载页", "还剩一款安卓机型待验证", "iPhone 和第一款安卓手机已验证通过，最后一款机型正在测试。", "核对最后一款安卓手机上的安装流程。",
            new String[][] {{"10:39", "首款安卓手机扫码下载成功。", "SuperAgent"},
                {"10:23", "iPhone 扫码后已打开中国区商店。", "SuperAgent"},
                {"10:11", "生产下载地址已更新，原二维码继续使用。", "SuperAgent"},
                {"09:50", "官网扫码后跳到了错误的商店区域。", "钉钉 · 产品群 · 小周"}});

    final int scene;
    final List<Item> items = new ArrayList<>();
    Demo(int scene) {
        this.scene=scene;
        if(scene==4) return;
        for(Item item:base) {
            if(scene==2 && item.id==0) continue;
            if(scene==1 && item.id==0) item=progress;
            if(scene==2 && item.id==1) item=tested;
            items.add(item);
        }
        if(scene==5) items.add(new Item(4,"wait","商户对账差异","已发出差异清单，等财务复核",
            "已找出两笔退款的入账时间差异，清单已交给财务。","等财务核对退款入账日期。",
            new String[][]{{"09:41","已把两笔退款的记录发给财务。","SuperAgent"},
                {"09:21","日结金额与退款报表不一致。","钉钉 · 结算群 · 小陈"}}));
    }
    Item find(int id) {
        for(Item m:items) if(m.id==id) return m;
        return null;
    }
    int count(int filter) {
        int n=0;
        for(Item m:items) if(filter==0 || m.stage==filter) n++;
        return n;
    }
    int visibleRows() { return Math.min(4,items.size()); }
    String lead() {
        if(items.isEmpty()) return "暂无跟进事项";
        Item first=items.get(0);
        if(first.stage==1) return "视频已切好，等你定修复范围";
        return first.id==0?"弹窗已修改，正在复测":"扫码下载只剩一款机型待测";
    }
    String example(int stage) {
        String title="暂无事项";
        for(Item item:items) if(item.stage==stage) {
            title=item.title;
            if(item!=items.get(0)) break;
        }
        return title;
    }
    int refresh() { return scene<2 ? scene+1 : scene; }
    String stamp() { return scene==3?"离线 · 10:26 的记录":times[scene]+" 更新"; }
}
