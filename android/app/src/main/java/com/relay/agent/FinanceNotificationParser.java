package com.relay.agent;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.Normalizer;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Conservative offline parser for Chinese payment notifications (WeChat Pay, Alipay,
 * bank & credit card apps, and bank transaction SMS).
 * Pre-strips balance/limit/card-tail/date/discount clauses before extracting transaction amounts
 * and returns diagnostic reasons for local troubleshooting.
 */
public final class FinanceNotificationParser {
    private static final String NUMBER = "([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)";
    private static final String UNIT_OPT = "(?:\\s*(?:元|人民币|CNY|RMB))?";
    private static final String UNIT_REQ = "(?:\\s*(?:元|人民币|CNY|RMB))";
    private static final String PAREN_NOTE = "(?:\\([^()]{1,16}\\))?";
    private static final String GAP = "(?:成功|完成|人民币|金额|交易|一笔|为|了|共|支出|收入|[:：,，\\s]|" + PAREN_NOTE + ")*";

    // Direct verb -> amount (supports commas, parenthesized payment methods like 支出(快捷支付)36.00元)
    private static final Pattern EXPENSE = Pattern.compile(
        "(?:付款金额|支付金额|消费金额|扣款金额|扣费金额|交易金额|转出金额|实付金额|刷卡金额|支出|消费|扣款|扣费|付款|支付|转出|已转账|转账成功|已付|实付|刷卡)"
            + GAP + "[¥￥]?\\s*" + NUMBER + UNIT_OPT,
        Pattern.CASE_INSENSITIVE
    );
    // Contextual merchant pattern: 向星巴克付款38.00元 / 在美团消费了35.80元 / 花呗自动扣款(美团)28.00元
    private static final Pattern EXPENSE_CONTEXT = Pattern.compile(
        "(?:支出|消费|扣款|扣费|付款|支付|转出|已付|刷卡|快捷支付|自动扣款|自动扣费|扫码付款)"
            + "[^。！？!?\n]{0,16}?"
            + "(?:[¥￥]\\s*" + NUMBER + UNIT_OPT + "|" + NUMBER + UNIT_REQ + ")",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern INCOME = Pattern.compile(
        "(?:到账金额|收款金额|入账金额|退款金额|转入金额|收入|入账|收款到账|收款|到账|转入|退款|收到转账)"
            + GAP + "[¥￥]?\\s*" + NUMBER + UNIT_OPT,
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern INCOME_CONTEXT = Pattern.compile(
        "(?:收入|入账|收款|到账|转入|退款|收到转账)"
            + "[^。！？!?\n]{0,16}?"
            + "(?:[¥￥]\\s*" + NUMBER + UNIT_OPT + "|" + NUMBER + UNIT_REQ + ")",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern CURRENCY = Pattern.compile(
        "(?:[¥￥]\\s*" + NUMBER + "|" + NUMBER + UNIT_REQ + ")",
        Pattern.CASE_INSENSITIVE
    );

    // Bank & card apps (app names & well-known package prefixes)
    private static final Pattern BANK_NAME = Pattern.compile(
        "工商银行|建设银行|农业银行|中国银行|交通银行|招商银行|邮储银行|邮政储蓄|浦发银行|中信银行|民生银行|兴业银行|平安银行|光大银行|广发银行|华夏银行|北京银行|上海银行|江苏银行|宁波银行|网商银行|微众银行|手机银行|农商银行|农村商业银行|中国银联|云闪付|掌上生活|买单吧|发现精彩|动卡空间|阳光惠生活|全民生活|好兴动|工银e生活|缤纷生活|农行掌银|平安口袋银行|邮储信用卡|工行|建行|农行|中行|交行|招行"
    );
    private static final Pattern BANK_SHORTCODE = Pattern.compile(
        "(?:^|[^0-9])(95588|95533|95599|95566|95559|95555|95580|95528|95558|95568|95561|95511|95595|95508|95577|95526|95516|1069\\d{4,12})(?:[^0-9]|$)"
    );
    private static final String[] BANK_PKG_PREFIXES = new String[] {
        "com.unionpay",
        "com.cmbchina.",
        "com.icbc",
        "com.chinamworld.",
        "com.bankcomm.",
        "com.android.bankabc",
        "com.pingan.paces.",
        "com.spdbccc.",
        "com.ecitic.",
        "com.cib.",
        "com.cebbank.",
        "com.cgbchina.",
        "com.psbc.",
        "cn.com.cmbc.",
        "com.hxb."
    };
    private static final Set<String> SMS_PACKAGES = new HashSet<>(Arrays.asList(
        "com.android.mms",
        "com.miui.mms",
        "com.xiaomi.mms",
        "com.google.android.apps.messaging",
        "com.samsung.android.messaging",
        "com.huawei.message",
        "com.hihonor.message",
        "com.oplus.mms",
        "com.coloros.mms",
        "com.vivo.message",
        "com.oneplus.mms"
    ));
    private static final Pattern SMS_APP_NAME = Pattern.compile("^(?:短信|信息|消息|Messages)$", Pattern.CASE_INSENSITIVE);

    // Strip non-transaction noise BEFORE extracting amounts
    private static final Pattern BALANCE_CLAUSE = Pattern.compile(
        "(?:活期|账户|当前|可用|卡内|最新|剩余|电子账户|理财|储蓄|活期储蓄)?(?:余额|可用额度|剩余额度|信用额度|透支额度)"
            + "(?:为|人民币|约|[:：\\s])*[¥￥]?\\s*[0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?" + UNIT_OPT,
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern DISCOUNT_CLAUSE = Pattern.compile(
        "(?:已?立减|已?优惠|已?抵扣|随机减|实省|共省|补贴|红包抵扣)"
            + "(?:了|金额|[:：\\s])*[¥￥]?\\s*[0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?" + UNIT_OPT,
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern CARD_TAIL = Pattern.compile("(?:尾号|末四位|卡号|账户)\\s*[*xX]*[0-9]{4,}");
    private static final Pattern DATE_TIME = Pattern.compile(
        "\\d{4}[-/年]\\d{1,2}[-/月]\\d{1,2}日?|\\d{1,2}月\\d{1,2}日|\\d{1,2}:\\d{2}(?::\\d{2})?"
    );
    private static final Pattern GROUP_COUNT_PREFIX = Pattern.compile("^\\[\\d+条\\]\\s*");

    // Unsafe / non-completed / promotional patterns (narrowed so real 余额宝付款 & 支付后已立减 are NOT falsely blocked)
    private static final Pattern UNSAFE = Pattern.compile(
        "验证码|校验码|动态密码|动态码|付款码|支付密码|验证身份|"
            + "(?:支付|付款|转账|扣款|交易|退款).{0,4}(?:失败|取消|关闭|未完成)|"
            + "(?:待|等待|请|尚未|未)(?:付款|支付|确认|收款|到账)|"
            + "转账申请|收款请求|付款请求|退款申请|退款中|退款处理|申请中|付款中|支付中|转账中|"
            + "待领取|未领取|待入账|预计|即将扣款|将于|待扣|"
            + "优惠券|消费券|红包优惠|立减金|最高可|最高立减|满\\d+减\\d+|"
            + "累计消费|累计支出|本月账单|账单日|还款提醒|充值|提现|"
            + "(?:转入|转出|存入|取出|收益|昨日收益).{0,6}(?:余额宝|零钱通)|"
            + "(?:余额宝|零钱通).{0,6}(?:转入|转出|存入|取出|收益|充值|提现)"
    );
    private static final Pattern FOREIGN = Pattern.compile(
        "美元|港币|港元|日元|欧元|英镑|USD|HKD|JPY|EUR|GBP|US\\$",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern WECHAT_SERVICE = Pattern.compile(
        "微信支付|微信收款助手|微信支付凭证|微信转账|收款到账通知|微信收款通知"
    );
    private static final Pattern DEBIT_SIGNAL = Pattern.compile(
        "支出|消费|扣款|扣费|付款成功|支付成功|成功付款|成功支付|已支付|付款金额|支付金额|转出|转账成功|已付|实付|刷卡|扫码付款|自动扣款|自动扣费|快捷支付|网上支付|账单支付|一笔支出|一笔付款|花呗付款|花呗消费|支付宝付款|付款给|付款了|支付了|付款[，,：:\\s]*(?:金额|人民币|[¥￥0-9])|支付[：:\\s]*[¥￥0-9]|向[^。！？!?\\n]{1,12}(?:付款|支付)"
    );
    private static final Pattern CREDIT_SIGNAL = Pattern.compile(
        "收入|入账|到账|收款成功|收款金额|收款到账|退款成功|退款金额|已退款|收到转账|收到一笔|转入成功|退款[，,：:\\s]*(?:金额|人民币|[¥￥0-9])|收款[，,：:\\s]*(?:金额|人民币|[¥￥0-9])"
    );
    private static final Pattern REFERENCE = Pattern.compile(
        "(?:交易单号|订单号|交易号|流水号)[:：\\s]*([a-zA-Z0-9_-]{6,80})"
    );
    private static final Pattern MASK_LONG_NUMBERS = Pattern.compile("\\b[0-9]{6,}\\b");

    public static final class Payment {
        public final String channel;
        public final String direction;
        public final long amountMinor;
        public final String reference;

        public Payment(String channel, String direction, long amountMinor, String reference) {
            this.channel = channel;
            this.direction = direction;
            this.amountMinor = amountMinor;
            this.reference = reference;
        }
    }

    public static final class ParseResult {
        public final Payment payment;
        public final String channel;
        public final String outcome;
        public final String reason;
        public final String maskedPreview;

        public ParseResult(Payment payment, String channel, String outcome, String reason, String maskedPreview) {
            this.payment = payment;
            this.channel = channel;
            this.outcome = outcome;
            this.reason = reason;
            this.maskedPreview = maskedPreview;
        }
    }

    private FinanceNotificationParser() {}

    private static String stripGroupPrefix(String raw) {
        if (raw == null) return "";
        return GROUP_COUNT_PREFIX.matcher(raw.trim()).replaceFirst("");
    }

    public static boolean isSmsPackage(String packageName, String appName) {
        if (packageName != null && SMS_PACKAGES.contains(packageName)) return true;
        return appName != null && SMS_APP_NAME.matcher(appName.trim()).matches();
    }

    private static boolean isBankApp(String packageName, String appName) {
        if (appName != null && BANK_NAME.matcher(appName).find()) return true;
        if (packageName != null) {
            String lower = packageName.toLowerCase(Locale.US);
            for (String prefix : BANK_PKG_PREFIXES) {
                if (lower.startsWith(prefix)) return true;
            }
        }
        return false;
    }

    public static String channel(String packageName, String appName) {
        return channel(packageName, appName, "", "");
    }

    public static String channel(String packageName, String appName, String title, String text) {
        if ("com.tencent.mm".equals(packageName)) return "wechat";
        if ("com.eg.android.AlipayGphone".equals(packageName)) return "alipay";
        if (isBankApp(packageName, appName)) return "bank";
        if (isSmsPackage(packageName, appName)) {
            String combined = (title == null ? "" : title) + " " + (text == null ? "" : text);
            if (BANK_NAME.matcher(combined).find() || BANK_SHORTCODE.matcher(combined).find()) {
                return "bank";
            }
        }
        return null;
    }

    /** Also used to keep payment notices out of generic chat context, even if amount parsing fails. */
    public static boolean isFinanceNotice(String packageName, String appName, String title, String text) {
        String source = channel(packageName, appName, title, text);
        if (source == null) return false;
        if (!"wechat".equals(source)) return true;
        String heading = stripGroupPrefix(title);
        String body = stripGroupPrefix(text);
        return WECHAT_SERVICE.matcher(heading).find()
            || body.startsWith("微信支付")
            || body.startsWith("微信收款");
    }

    public static Payment parse(String packageName, String appName, String title, String text) {
        return parseWithReason(packageName, appName, title, text).payment;
    }

    public static ParseResult parseWithReason(String packageName, String appName, String title, String text) {
        String source = channel(packageName, appName, title, text);
        String preview = buildMaskedPreview(title, text);

        if (source == null || !isFinanceNotice(packageName, appName, title, text)) {
            return new ParseResult(null, source == null ? "unknown" : source, "skipped", "not_finance_source", preview);
        }

        String rawHeading = stripGroupPrefix(title);
        String rawBody = stripGroupPrefix(text);
        String content = Normalizer.normalize(rawHeading + " " + rawBody, Normalizer.Form.NFKC);

        if (UNSAFE.matcher(content).find()) {
            return new ParseResult(null, source, "skipped", "unsafe_keyword", preview);
        }
        if (FOREIGN.matcher(content).find()) {
            return new ParseResult(null, source, "skipped", "foreign_currency", preview);
        }

        // Pre-strip non-transaction numeric segments (balances, credit limits, discounts, card tails, dates)
        String cleaned = stripNonTransactionNoise(content);

        boolean credit = CREDIT_SIGNAL.matcher(cleaned).find();
        boolean debit = DEBIT_SIGNAL.matcher(cleaned).find();

        // Check direct verb+amount first; if neither matched, allow short-context merchant/paren phrases
        Long income = uniqueAmount(INCOME, cleaned);
        Long expense = uniqueAmount(EXPENSE, cleaned);

        boolean directExpenseMatched = EXPENSE.matcher(cleaned).find();
        boolean directIncomeMatched = INCOME.matcher(cleaned).find();

        if (expense == null && income == null && !directExpenseMatched && !directIncomeMatched) {
            expense = uniqueAmount(EXPENSE_CONTEXT, cleaned);
            income = uniqueAmount(INCOME_CONTEXT, cleaned);
        }

        String direction;
        Long value;
        if (income != null && credit && expense == null) {
            direction = "income";
            value = income;
        } else if (expense != null && debit && income == null) {
            direction = "expense";
            value = expense;
        } else if (expense == null && income == null && credit != debit) {
            if (directExpenseMatched || directIncomeMatched
                || EXPENSE_CONTEXT.matcher(cleaned).find()
                || INCOME_CONTEXT.matcher(cleaned).find()) {
                return new ParseResult(null, source, "skipped", "ambiguous_amount", preview);
            }
            value = uniqueAmount(CURRENCY, cleaned);
            if (value == null) {
                boolean hasAnyCurrency = CURRENCY.matcher(cleaned).find();
                String reason = hasAnyCurrency
                    ? "ambiguous_amount"
                    : ("wechat".equals(source) && content.contains("微信支付凭证") ? "wechat_no_amount_placeholder" : "no_amount");
                return new ParseResult(null, source, "skipped", reason, preview);
            }
            direction = credit ? "income" : "expense";
        } else if (expense != null && income != null) {
            return new ParseResult(null, source, "skipped", "ambiguous_direction", preview);
        } else if (!credit && !debit) {
            String reason = ("wechat".equals(source) && content.contains("微信支付凭证"))
                ? "wechat_no_amount_placeholder"
                : "no_direction";
            return new ParseResult(null, source, "skipped", reason, preview);
        } else {
            return new ParseResult(null, source, "skipped", "ambiguous_direction", preview);
        }

        if (value == null || value <= 0 || value > 10_000_000_000L) {
            return new ParseResult(null, source, "skipped", "amount_out_of_range", preview);
        }

        Matcher reference = REFERENCE.matcher(content);
        Payment payment = new Payment(
            source,
            direction,
            value,
            reference.find() ? hash(packageName + ":" + reference.group(1)) : ""
        );
        return new ParseResult(
            payment,
            source,
            "parsed",
            "income".equals(direction) ? "parsed_income" : "parsed_expense",
            preview
        );
    }

    private static String stripNonTransactionNoise(String content) {
        String s = BALANCE_CLAUSE.matcher(content).replaceAll(" ");
        s = DISCOUNT_CLAUSE.matcher(s).replaceAll(" ");
        s = CARD_TAIL.matcher(s).replaceAll(" ");
        s = DATE_TIME.matcher(s).replaceAll(" ");
        return s;
    }

    private static final Pattern MASK_OTP = Pattern.compile(
        "(验证码|校验码|动态码|动态密码|安全码|支付密码|登录码|OTP|code)([：:\\s是为]*?)([0-9]{4,8})",
        Pattern.CASE_INSENSITIVE
    );

    private static String buildMaskedPreview(String title, String text) {
        String combined = ((title == null ? "" : title.trim()) + " · " + (text == null ? "" : text.trim())).trim();
        if (combined.startsWith("·")) combined = combined.substring(1).trim();
        if (combined.endsWith("·")) combined = combined.substring(0, combined.length() - 1).trim();
        String masked = MASK_OTP.matcher(combined).replaceAll("$1$2***");
        masked = CARD_TAIL.matcher(masked).replaceAll("尾号****");
        masked = MASK_LONG_NUMBERS.matcher(masked).replaceAll("****");
        return masked.length() > 96 ? masked.substring(0, 96) + "…" : masked;
    }

    private static Long uniqueAmount(Pattern pattern, String content) {
        Matcher matcher = pattern.matcher(content);
        Long value = null;
        while (matcher.find()) {
            int groupIndex = 1;
            String raw = matcher.group(1);
            if (raw == null && matcher.groupCount() > 1) {
                raw = matcher.group(2);
                groupIndex = 2;
            }
            if (raw == null) continue;
            // Reject a truncated match (three decimal places / malformed grouping).
            int end = matcher.end(groupIndex);
            if (end < content.length() && (content.charAt(end) == '.'
                || Character.isDigit(content.charAt(end))
                || (content.charAt(end) == ',' && end + 1 < content.length() && Character.isDigit(content.charAt(end + 1))))) {
                return null;
            }
            try {
                long next = new BigDecimal(raw.replace(",", "")).movePointRight(2).longValueExact();
                if (value != null && value != next) return null;
                value = next;
            } catch (RuntimeException error) {
                return null;
            }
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
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }
}
