package com.relay.agent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name="FinanceBridge")
public class FinanceBridgePlugin extends Plugin {
    private static final ExecutorService EXECUTOR=Executors.newSingleThreadExecutor();
    @PluginMethod public void configure(PluginCall call) {
        EXECUTOR.execute(()->{try {
            FinanceLedger ledger=FinanceLedger.get(getContext());
            Number threshold=call.getData().opt("thresholdMinor") instanceof Number?(Number)call.getData().opt("thresholdMinor"):null;
            ledger.configure(call.getBoolean("enabled"),call.getBoolean("cloudEnabled"),threshold==null?null:threshold.longValue(),call.getString("serverUrl"));
            FinanceUploadService.schedule(getContext());JSObject result=new JSObject();result.put("ok",true);call.resolve(result);
        }catch(Exception error){call.reject(error.getMessage());}});
    }
    @PluginMethod public void getSnapshot(PluginCall call) {
        EXECUTOR.execute(()->{try {
            String month=call.getString("month",new SimpleDateFormat("yyyy-MM",Locale.US).format(new Date()));
            if(month==null||!month.matches("[0-9]{4}-(0[1-9]|1[0-2])"))throw new IllegalArgumentException("月份无效");
            SimpleDateFormat format=new SimpleDateFormat("yyyy-MM-dd",Locale.US);format.setLenient(false);
            Date start=format.parse(month+"-01");Calendar end=Calendar.getInstance();end.setTime(start);end.add(Calendar.MONTH,1);
            call.resolve(JSObject.fromJSONObject(FinanceLedger.get(getContext()).snapshot(start.getTime(),end.getTimeInMillis())));
        }catch(Exception error){call.reject(error.getMessage());}});
    }
    @PluginMethod public void refresh(PluginCall call) {
        EXECUTOR.execute(()->{try {
            if(Boolean.TRUE.equals(call.getBoolean("retryRejected",false)))FinanceLedger.get(getContext()).retryRejected();
            FinanceUploadService.schedule(getContext());
            FinanceUploadService.refreshInsights(getContext());JSObject result=new JSObject();result.put("ok",true);call.resolve(result);
        }catch(Exception error){call.reject("云端财务分析尚未连接："+error.getMessage());}});
    }
}
