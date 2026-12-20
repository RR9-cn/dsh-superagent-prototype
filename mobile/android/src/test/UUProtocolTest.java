package cn.superagent.mate;

public final class UUProtocolTest {
    public static void main(String[] args) {
        String bind=UUProtocol.CALLBACK+"bind?nonce=n";
        String pip=UUProtocol.CALLBACK+"pip?state=n";
        String success=bind+"&anonymous_device_id=a%2Bb%2Fc%3D";
        assert UUProtocol.request("bind","n",null).equals(
            "uuremote://external/device/authorize?callback=cn.superagent.mate.uu%3A%2F%2Fresult%2Fbind&nonce=n");
        String base="uuremote://external/device/control?anonymous_device_id=a%2Bb%2Fc%3D&window_type=";
        assert UUProtocol.request("pip","n","a+b/c=").equals(base+"1&callback=cn.superagent.mate.uu%3A%2F%2Fresult%2Fpip%3Fstate%3Dn");
        assert UUProtocol.request("full","n","a+b/c=").equals(base+"0");
        UUProtocol.Pending b=new UUProtocol.Pending("bind","n",10);
        for(String bad:new String[]{null,bind,success+"#x",success+"&nonce=n",success+"&error=user_cancel",
                success+"&extra=1",success.replace("result","evil"),success.replace("=n","=x"),
                success.replace("nonce","state"),bind+"&anonymous_device_id=%00",pip+"&status=success"})
            assert b.accept(bad,11)==null;
        assert b.accept(success,9)==null && b.accept(success,10+UUProtocol.TTL)==null;
        assert b.accept(success,11).device.equals("a+b/c=");
        assert b.accept(success,12)==null;
        assert new UUProtocol.Pending("bind","n",0).accept(bind+"&error=user_cancel",1).error.equals("user_cancel");
        UUProtocol.Pending p=new UUProtocol.Pending("pip","n",10);
        for(String bad:new String[]{success,pip+"&status=failure",pip+"&status=success&reason=busy",
                pip+"&status=unknown",pip+"&status=success&state=n",pip+"&status=success&anonymous_device_id=x"})
            assert p.accept(bad,11)==null;
        assert p.accept(pip+"&status=failure&reason=device_offline",11).error.equals("device_offline");
        assert p.accept(pip+"&status=success",12)==null;
        assert new UUProtocol.Pending("pip","n",0).accept(pip+"&status=success",1).error==null;
        assert new UUProtocol.Pending("full","n",0).accept(pip+"&status=success",1)==null;
        System.out.println("UU protocol tests passed");
    }
}
