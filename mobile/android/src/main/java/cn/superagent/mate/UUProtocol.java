package cn.superagent.mate;

import java.net.*;
import java.util.*;

final class UUProtocol {
    static final String CLIENT="com.netease.uuremote";
    static final String CALLBACK="cn.superagent.mate.uu://result/";
    static final String ROOT="uuremote://external/device/";
    static final long TTL=600_000L;

    static String encode(String value) {
        try { return URLEncoder.encode(value,"UTF-8").replace("+","%20"); }
        catch(java.io.UnsupportedEncodingException impossible) { throw new AssertionError(); }
    }

    static String request(String kind,String token,String device) {
        switch(kind) {
            case "bind": return ROOT+"authorize?callback="+encode(CALLBACK+"bind")+"&nonce="+token;
            case "pip": return ROOT+"control?anonymous_device_id="+encode(device)
                    +"&window_type=1&callback="+encode(CALLBACK+"pip?state="+token);
            case "full": return ROOT+"control?anonymous_device_id="+encode(device)+"&window_type=0";
            default: throw new IllegalArgumentException();
        }
    }

    static final class Result {
        final String device, error;
        Result(String device,String error) { this.device=device; this.error=error; }
    }

    static final class Pending {
        final String kind,token;
        final long start;
        private boolean used;
        Pending(String kind,String token,long start) {
            this.kind=kind;
            this.token=token;
            this.start=start;
        }
        boolean live(long now) {
            return !used && now>=start && now-start<TTL && !token.isEmpty()
                    && ("bind".equals(kind)||"pip".equals(kind));
        }
        Result accept(String url,long now) {
            if(!live(now) || url==null || url.length()>8192 || !url.startsWith(CALLBACK+kind+"?")) return null;
            Map<String,String> fields=new HashMap<>();
            try {
                URI uri=new URI(url);
                if(uri.getRawFragment()!=null) return null;
                for(String pair:uri.getRawQuery().split("&",-1)) {
                    int eq=pair.indexOf('=');
                    if(eq<1) return null;
                    String value=URLDecoder.decode(pair.substring(eq+1).replace("+","%2B"),"UTF-8");
                    if(value.isEmpty() || fields.put(pair.substring(0,eq),value)!=null) return null;
                }
            } catch(Exception malformed) { return null; }
            String id=null, error=null;
            if(kind.equals("bind")) {
                if(!token.equals(fields.remove("nonce"))) return null;
                id=fields.remove("anonymous_device_id");
                error=fields.remove("error");
                if((id==null)==(error==null) || (id!=null && !id.matches("[!-~]{1,2048}"))) return null;
            } else {
                if(!token.equals(fields.remove("state"))) return null;
                String status=fields.remove("status");
                error=fields.remove("reason");
                if(!(error==null?"success":"failure").equals(status)) return null;
            }
            if(!fields.isEmpty() || (error!=null && !error.matches("[a-z_]{1,64}"))) return null;
            used=true;
            return new Result(id,error);
        }
    }
}
