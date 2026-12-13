package com.relay.agent;

import org.junit.Test;
import static org.junit.Assert.*;

public class FinanceNotificationParserTest {
    private FinanceNotificationParser.Payment wx(String title, String body) {
        return FinanceNotificationParser.parse("com.tencent.mm", "微信", title, body);
    }
    private FinanceNotificationParser.Payment ali(String body) {
        return FinanceNotificationParser.parse("com.eg.android.AlipayGphone", "支付宝", "支付宝", body);
    }
    @Test public void localSourcesAndExactCents() {
        assertEquals("wechat", wx("微信支付", "付款金额￥500.00").channel);
        assertEquals(50000L, wx("微信支付", "付款金额￥500.00").amountMinor);
        assertEquals("alipay", ali("你已成功付款1,234.56元").channel);
        assertEquals(123456L, ali("你已成功付款1,234.56元").amountMinor);
        FinanceNotificationParser.Payment bank = FinanceNotificationParser.parse("bank.app", "招商银行", "动账通知", "您尾号1234的借记卡消费人民币600.50元，余额2000.00元");
        assertNotNull(bank); assertEquals("bank", bank.channel); assertEquals(60050L, bank.amountMinor);
        assertEquals(50000L, ali("付款金额500元，支付完成").amountMinor);
        assertEquals(50000L, ali("付款金额500,支付完成").amountMinor);
    }
    @Test public void receiptsIncomeAndRefunds() {
        assertEquals("income", wx("微信收款助手", "收款到账1000.00元").direction);
        assertEquals("income", ali("退款成功，退款金额50.00元").direction);
        assertEquals("expense", ali("支付成功，金额￥888.88").direction);
    }
    @Test public void rejectsChatAdsCodesAndUnfinishedPayments() {
        assertNull(wx("小明", "我刚给你转账成功500元"));
        for (String body : new String[] { "付款失败500元", "付款请求500元", "待支付500元", "退款申请，退款金额500元", "退款金额500元，尚未到账", "支付成功500元，验证码123456", "充值成功500元", "支付立减优惠券500元", "预计扣款500元", "支付成功500美元", "累计消费500元", "支付成功，余额500元", "付款金额0元", "付款金额500.123元", "付款金额1,23元" }) assertNull(body, ali(body));
        assertNull(FinanceNotificationParser.parse("com.chat", "聊天", "支付宝", "付款成功500元"));
        assertNull(FinanceNotificationParser.parse("com.tencent.mm", "微信", "银行卡", "消费500元"));
    }
    @Test public void ambiguousAmountsStayUnrecorded() {
        assertNull(ali("付款金额500元，付款金额600元"));
        assertNull(ali("付款金额500元，退款金额500元"));
        assertNull(ali("付款金额500元，退款金额600元"));
        assertNull(ali("新通知"));
    }
    @Test public void onlyLargeExpensesLeaveTheDevice() {
        assertFalse(FinanceNotificationParser.shouldUpload("expense", 49999, 50000));
        assertTrue(FinanceNotificationParser.shouldUpload("expense", 50000, 50000));
        assertTrue(FinanceNotificationParser.shouldUpload("expense", 60000, 50000));
        assertFalse(FinanceNotificationParser.shouldUpload("income", 200000, 50000));
        assertFalse(FinanceNotificationParser.shouldUpload("expense", 50000, 0));
    }
    @Test public void hashedReferencesStayStableWithoutExposingTradeNumbers() {
        assertEquals(ali("付款金额500元，订单号:ABC12345678").reference, ali("你已成功付款500元，订单号:ABC12345678").reference);
        assertEquals(64, ali("付款金额500元，订单号:ABC12345678").reference.length());
        assertTrue(FinanceNotificationParser.isFinanceNotice("com.eg.android.AlipayGphone", "支付宝", "金额已隐藏", "新账单"));
        assertTrue(FinanceNotificationParser.isFinanceNotice("com.tencent.mm", "微信", "微信支付", "您有新通知"));
    }

    @Test public void realWorldChinesePaymentFormats() {
        // Grouped WeChat notification prefix
        FinanceNotificationParser.Payment groupedWx = wx("[2条]微信支付", "[2条]微信支付: 已支付36.00元");
        assertNotNull(groupedWx);
        assertEquals("wechat", groupedWx.channel);
        assertEquals("expense", groupedWx.direction);
        assertEquals(3600L, groupedWx.amountMinor);

        // Comma/parenthesis/merchant between verb and amount
        assertEquals(3600L, ali("支出(快捷支付)36.00元，余额1,200.00元").amountMinor);
        assertEquals(1250L, ali("你有一笔支出，金额12.50元").amountMinor);
        assertEquals(3800L, ali("向星巴克付款38.00元").amountMinor);
        assertEquals(2580L, ali("支付宝付款：美团外卖 25.80元").amountMinor);
        assertEquals(3600L, ali("使用余额宝付款36.00元").amountMinor);
        assertEquals(3600L, ali("支付成功36.00元（已立减2.00元）").amountMinor);

        // WeChat refund still stays income (title 微信支付 must not falsely mark debit)
        FinanceNotificationParser.Payment wxRefund = wx("微信支付", "微信支付：退款50.00元");
        assertNotNull(wxRefund);
        assertEquals("income", wxRefund.direction);
        assertEquals(5000L, wxRefund.amountMinor);

        // Bank & card apps (UnionPay / CMB Life)
        FinanceNotificationParser.Payment unionPay = FinanceNotificationParser.parse(
            "com.unionpay", "云闪付", "消费提醒", "尾号6688消费人民币89.90元，可用额度19,910.10元"
        );
        assertNotNull(unionPay);
        assertEquals("bank", unionPay.channel);
        assertEquals("expense", unionPay.direction);
        assertEquals(8990L, unionPay.amountMinor);

        // Bank transaction SMS (MIUI/Android MMS + shortcode / bank name)
        FinanceNotificationParser.Payment ccbSms = FinanceNotificationParser.parse(
            "com.miui.mms", "短信", "95533",
            "【建设银行】您尾号8899的龙卡于05月12日14:20消费支出人民币128.50元，活期余额3,456.78元。"
        );
        assertNotNull(ccbSms);
        assertEquals("bank", ccbSms.channel);
        assertEquals("expense", ccbSms.direction);
        assertEquals(12850L, ccbSms.amountMinor);

        FinanceNotificationParser.Payment cmbIncomeSms = FinanceNotificationParser.parse(
            "com.android.mms", "信息", "95555",
            "【招商银行】您账户1234于05月12日10:05银联入账人民币5,000.00元，余额15,000.00元。"
        );
        assertNotNull(cmbIncomeSms);
        assertEquals("bank", cmbIncomeSms.channel);
        assertEquals("income", cmbIncomeSms.direction);
        assertEquals(500000L, cmbIncomeSms.amountMinor);

        // Non-bank SMS must remain ignored
        assertNull(FinanceNotificationParser.parse("com.miui.mms", "短信", "顺丰速运", "您的包裹已派送，消费0元"));
        assertFalse(FinanceNotificationParser.isFinanceNotice("com.miui.mms", "短信", "顺丰速运", "取件码1234"));
    }

    @Test public void parseDiagnosticsProvideReasonsAndMaskSecrets() {
        FinanceNotificationParser.ParseResult wxPlaceholder = FinanceNotificationParser.parseWithReason(
            "com.tencent.mm", "微信", "微信支付", "微信支付凭证"
        );
        assertNull(wxPlaceholder.payment);
        assertEquals("skipped", wxPlaceholder.outcome);
        assertEquals("wechat_no_amount_placeholder", wxPlaceholder.reason);

        FinanceNotificationParser.ParseResult otp = FinanceNotificationParser.parseWithReason(
            "com.miui.mms", "短信", "95555", "【招商银行】您尾号1234卡消费验证码 839201，订单号 9876543210"
        );
        assertNull(otp.payment);
        assertEquals("skipped", otp.outcome);
        assertEquals("unsafe_keyword", otp.reason);
        assertFalse(otp.maskedPreview.contains("839201"));
        assertFalse(otp.maskedPreview.contains("1234"));
        assertFalse(otp.maskedPreview.contains("9876543210"));
    }
}
