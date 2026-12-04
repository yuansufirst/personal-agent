package com.relay.agent;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.net.URI;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Network-constrained durable job. No WebView, session prompt, or chat message is involved. */
public class FinanceUploadService extends JobService {
    private static final int JOB_ID = 4302;
    private static final OkHttpClient HTTP = new OkHttpClient.Builder().connectTimeout(15,TimeUnit.SECONDS).readTimeout(20,TimeUnit.SECONDS).callTimeout(30,TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build();
    private volatile boolean stopped;
    private volatile Call currentCall;
    public static void schedule(Context context) {
        try {
        if (!FinanceLedger.get(context).hasPending()) return;
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;
        for (JobInfo job : scheduler.getAllPendingJobs()) if (job.getId()==JOB_ID) return;
        scheduler.schedule(new JobInfo.Builder(JOB_ID,new ComponentName(context,FinanceUploadService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).setBackoffCriteria(30000,JobInfo.BACKOFF_POLICY_EXPONENTIAL).build());
        } catch (RuntimeException ignored) { /* Keep the durable outbox; foreground resume can retry scheduling. */ }
    }
    @Override public boolean onStartJob(JobParameters parameters) {
        stopped = false;
        new Thread(() -> {
            boolean retry = uploadPending();
            if (!stopped) new Handler(Looper.getMainLooper()).post(() -> { if (!stopped) jobFinished(parameters,retry); });
        },"relay-finance-upload").start();
        return true;
    }
    @Override public boolean onStopJob(JobParameters parameters) { stopped=true; Call call=currentCall; if(call!=null)call.cancel(); return true; }
    private boolean uploadPending() {
        FinanceLedger ledger = FinanceLedger.get(this);
        try {
            String server = ledger.server();
            JSONArray pending = ledger.pending();
            for (int index=0;index<pending.length();index++) {
                if (stopped || !ledger.cloudEnabled() || !server.equals(ledger.server())) return false;
                JSONObject event=pending.getJSONObject(index);String id=event.getString("id");
                try {
                    JSONObject payload=new JSONObject();payload.put("schemaVersion",1);payload.put("event",event);
                    Request request=new Request.Builder().url(server+"/api/finance/events").header("Origin",origin(server)).header("Idempotency-Key",id)
                        .post(RequestBody.create(payload.toString(),MediaType.parse("application/json; charset=utf-8"))).build();
                    currentCall=HTTP.newCall(request);
                    try(Response response=currentCall.execute()) {
                        if(stopped)return true;
                        String raw=readBody(response);
                        if(!response.isSuccessful()) {
                            boolean rejected=response.code()==400||response.code()==422||response.code()==409;
                            ledger.mark(id,server,rejected?"rejected":"pending",response.code()==404?"服务器财务接口尚未部署":"财务上传未确认（HTTP "+response.code()+"）");
                            if(!rejected)return true;
                            continue;
                        }
                        JSONObject body=new JSONObject(raw);
                        if(response.isSuccessful() && body.optBoolean("ok") && body.optBoolean("accepted") && id.equals(body.optString("eventId")) && id.equals(body.optString("receiptId"))) ledger.mark(id,server,"sent","");
                        else {
                            boolean rejected=response.code()==400||response.code()==422||response.code()==409;
                            ledger.mark(id,server,rejected?"rejected":"pending",response.code()==404?"服务器财务接口尚未部署":"财务上传未确认（HTTP "+response.code()+"）");
                            if(!rejected)return true;
                        }
                    }
                } catch(Exception error) {
                    ledger.mark(id,server,"pending",stopped?"上传已暂停，等待重试":"财务同步连接失败，等待重试");return true;
                } finally { currentCall=null; }
            }
            if(!stopped && ledger.cloudEnabled()) try { refreshInsights(this); } catch(Exception ignored) {}
            return ledger.hasPending();
        } catch(Exception error) { return true; }
    }
    public static void refreshInsights(Context context) throws Exception {
        FinanceLedger ledger=FinanceLedger.get(context);String server=ledger.server();
        if(server.isEmpty()||!ledger.cloudEnabled())return;
        Request request=new Request.Builder().url(server+"/api/finance/insights").header("Origin",origin(server)).get().build();
        try(Response response=HTTP.newCall(request).execute()) {
            JSONObject body=new JSONObject(readBody(response));
            if(!response.isSuccessful()||!body.optBoolean("ok")||body.optJSONArray("items")==null)throw new IllegalStateException("财务分析接口未就绪");
            ledger.saveInsights(server,body.getJSONArray("items"));
        }
    }
    private static String readBody(Response response) throws Exception {
        if(response.body()==null)return "{}";
        try(java.io.InputStream input=response.body().byteStream();java.io.ByteArrayOutputStream output=new java.io.ByteArrayOutputStream()) {
            byte[] bytes=new byte[4096];int read;
            while((read=input.read(bytes))!=-1){if(output.size()+read>524288)throw new IllegalStateException("财务响应过大");output.write(bytes,0,read);}
            return output.toString("UTF-8");
        }
    }
    private static String origin(String server) throws Exception { URI uri=new URI(server);return uri.getScheme()+"://"+uri.getRawAuthority(); }
}
