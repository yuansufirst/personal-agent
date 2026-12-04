package com.relay.agent;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.Normalizer;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Conservative, offline parsing. A payment notification is evidence, never a bank statement. */
public final class FinanceNotificationParser {
    private static final String NUMBER = "([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)";
    private static final String GAP = "(?:成功|完成|人民币|金额|交易|为|了|共|支出|[:：\\s])*";
    private static final Pattern EXPENSE = Pattern.compile(
        "(?:付款金额|支付金额|消费金额|扣款金额|交易金额|转出金额|支出|消费|扣款|付款|支付|转出|已转账|转账成功|已付)"
        + GAP + "[¥￥]?\\s*" + NUMBER + "(?:\\s*(?:元|CNY|RMB))?", Pattern.CASE_INSENSITIVE);
    private static final Pattern INCOME = Pattern.compile(
        "(?:到账金额|收款金额|入账金额|退款金额|收入|入账|收款到账|收款|到账|转入|退款|收到转账)"
        + GAP + "[¥￥]?\\s*" + NUMBER + "(?:\\s*(?:元|CNY|RMB))?", Pattern.CASE_INSENSITIVE);
    private static final Pattern CURRENCY = Pattern.compile("(?:[¥￥]\\s*" + NUMBER + "|" + NUMBER + "\\s*(?:元|人民币|CNY|RMB))", Pattern.CASE_INSENSITIVE);
    private static final Pattern BANK = Pattern.compile("工商银行|建设银行|农业银行|中国银行|交通银行|招商银行|邮储银行|邮政储蓄|浦发银行|中信银行|民生银行|兴业银行|平安银行|光大银行|广发银行|华夏银行|北京银行|上海银行|江苏银行|宁波银行|网商银行|微众银行|手机银行|农商银行|农村商业银行");
    private static final Pattern UNSAFE = Pattern.compile("验证码|校验码|动态密码|付款码|支付密码|验证身份|(?:支付|付款|转账|扣款|交易|退款).{0,4}(?:失败|取消|关闭|未完成)|(?:待|等待|请|尚未|未)(?:付款|支付|确认|收款|到账)|转账申请|收款请求|付款请求|退款申请|退款中|退款处理|申请中|付款中|支付中|转账中|待领取|未领取|待入账|预计|即将扣款|将于|待扣|优惠券|红包优惠|满减|最高可|立减|累计消费|累计支出|本月账单|账单日|可用额度|还款提醒|充值|提现|零钱通|余额宝");
    private static final Pattern FOREIGN = Pattern.compile("美元|港币|港元|日元|欧元|英镑|USD|HKD|JPY|EUR|GBP|US\\$", Pattern.CASE_INSENSITIVE);
    private static final Pattern WECHAT_SERVICE = Pattern.compile("微信支付|微信收款助手|微信支付凭证|微信转账|收款到账通知|微信收款通知");
    private static final Pattern DEBIT_SIGNAL = Pattern.compile("支出|消费|扣款|付款成功|支付成功|转出|转账成功|已付|付款金额|支付金额|成功付款|成功支付");
    private static final Pattern CREDIT_SIGNAL = Pattern.compile("收入|入账|到账|收款成功|收款金额|退款成功|退款金额|收到转账");
    private static final Pattern REFERENCE = Pattern.compile("(?:交易单号|订单号|交易号|流水号)[:：\\s]*([a-zA-Z0-9_-]{6,80})");

    public static final class Payment {
        public final String channel;
        public final String direction;
        public final long amountMinor;
        public final String reference;
        public Payment(String channel, String direction, long amountMinor, String reference) {
            this.channel = channel; this.direction = direction; this.amountMinor = amountMinor; this.reference = reference;
        }
    }

    private FinanceNotificationParser() {}
    public static String channel(String packageName, String appName) {
        if ("com.tencent.mm".equals(packageName)) return "wechat";
        if ("com.eg.android.AlipayGphone".equals(packageName)) return "alipay";
        if (BANK.matcher(appName == null ? "" : appName).find()) return "bank";
        return null;
    }
    /** Also used to keep payment notices out of generic chat context, even if amount parsing fails. */
    public static boolean isFinanceNotice(String packageName, String appName, String title, String text) {
        String source = channel(packageName, appName);
        if (source == null) return false;
        if (!"wechat".equals(source)) return true;
        String heading = title == null ? "" : title;
        return WECHAT_SERVICE.matcher(heading).find() || (text != null && text.trim().startsWith("微信支付"));
    }
    public static Payment parse(String packageName, String appName, String title, String text) {
        if (!isFinanceNotice(packageName, appName, title, text)) return null;
        String content = Normalizer.normalize((title == null ? "" : title) + " " + (text == null ? "" : text), Normalizer.Form.NFKC);
        if (UNSAFE.matcher(content).find() || FOREIGN.matcher(content).find()) return null;
        boolean credit = CREDIT_SIGNAL.matcher(content).find();
        boolean debit = DEBIT_SIGNAL.matcher(content).find();
        // Balance in a debit notice does not by itself imply a credit. Income wins only
        // if its action has an amount, not merely because the source title says 支付.
        Long income = uniqueAmount(INCOME, content);
        Long expense = uniqueAmount(EXPENSE, content);
        String direction;
        Long value;
        if (income != null && credit && expense == null) { direction = "income"; value = income; }
        else if (expense != null && debit && income == null) { direction = "expense"; value = expense; }
        else if (expense == null && income == null && credit != debit) {
            if (EXPENSE.matcher(content).find() || INCOME.matcher(content).find()) return null;
            value = uniqueAmount(CURRENCY, content);
            direction = credit ? "income" : "expense";
            // A bare amount is only safe in a receipt whose entire text does not
            // also contain balance/limit totals or digits that could be account ids.
            if (content.contains("余额") || content.contains("额度")) return null;
        } else return null;
        if (value == null || value <= 0 || value > 10_000_000_000L) return null;
        Matcher reference = REFERENCE.matcher(content);
        return new Payment(channel(packageName, appName), direction, value,
            reference.find() ? hash(packageName + ":" + reference.group(1)) : "");
    }
    private static Long uniqueAmount(Pattern pattern, String content) {
        Matcher matcher = pattern.matcher(content);
        Long value = null;
        while (matcher.find()) {
            String raw = matcher.group(1);
            if (raw == null && matcher.groupCount() > 1) raw = matcher.group(2);
            // Reject a truncated match (three decimal places / malformed grouping).
            // Check the number boundary, not trailing punctuation after its unit.
            // NFKC turns a normal Chinese sentence comma into an ASCII comma.
            int end = matcher.end(matcher.group(1) != null ? 1 : 2);
            if (end < content.length() && (content.charAt(end) == '.' || Character.isDigit(content.charAt(end))
                || (content.charAt(end) == ',' && end + 1 < content.length() && Character.isDigit(content.charAt(end + 1))))) return null;
            try {
                long next = new BigDecimal(raw.replace(",", "")).movePointRight(2).longValueExact();
                if (value != null && value != next) return null;
                value = next;
            } catch (RuntimeException error) { return null; }
        }
        return value;
    }
    public static boolean shouldUpload(String direction, long amountMinor, long thresholdMinor) {
        return "expense".equals(direction) && amountMinor >= thresholdMinor && thresholdMinor > 0;
    }
    public static String hash(String input) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder result = new StringBuilder();
            for (byte part : digest) result.append(String.format(Locale.US, "%02x", part & 255));
            return result.toString();
        } catch (Exception error) { throw new IllegalStateException(error); }
    }
}
