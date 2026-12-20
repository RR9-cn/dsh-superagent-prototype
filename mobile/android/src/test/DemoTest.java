package cn.superagent.mate;

public final class DemoTest {
    public static void main(String[] args) {
        Demo now=new Demo(0);
        assert now.count(0)==4 && now.count(1)==1 && now.count(2)==2 && now.count(3)==1;
        assert now.visibleRows()==4 && now.lead().contains("等你");
        Demo more=new Demo(5);
        assert more.count(0)==5 && more.count(3)==2 && more.visibleRows()==4;
        assert more.find(4).title.equals("商户对账差异");
        assert more.items.get(3).id==3 && more.example(3).equals("订单导出超时");
        Demo next=new Demo(now.refresh());
        assert next.count(1)==0 && next.count(2)==3;
        assert next.find(0).events[1][2].equals("你 · 电脑端");
        assert next.find(0).at.equals("10:30");
        Demo done=new Demo(next.refresh());
        assert done.count(0)==3 && done.find(0)==null && done.visibleRows()==3;
        assert done.items.get(0)==done.find(1) && done.find(1).at.equals("10:39");
        assert done.refresh()==2;
        Demo offline=new Demo(3);
        assert offline.items.equals(now.items) && offline.refresh()==3;
        assert offline.stamp().contains("离线 · 10:26");
        Demo empty=new Demo(4);
        assert empty.items.isEmpty() && empty.visibleRows()==0 && empty.refresh()==4;
        for(int s=0;s<Demo.scenes.length;s++) {
            Demo d=new Demo(s);
            for(Demo.Item item:d.items) {
                assert d.find(item.id)==item && item.stage>0;
                String last="24:00";
                for(String[] event:item.events) {
                    assert event[0].compareTo(last)<0 && !event[2].isEmpty();
                    last=event[0];
                }
            }
        }
        System.out.println("Mate demo tests passed");
    }
}
