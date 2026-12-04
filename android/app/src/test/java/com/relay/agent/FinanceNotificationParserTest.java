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
}
