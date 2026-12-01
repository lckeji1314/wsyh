# 易支付

官方 `yingce.payment/v1` 支付插件。兼容常见易支付网关：V1/MD5 `mapi.php` 接口下单、V1/MD5 `submit.php` 页面跳转，以及 V2/RSA `/api/pay/create`。可同时启用支付宝、微信、QQ 钱包、USDT 及网关自定义通道，用户在充值面板逐个选择。协议实现参考 [acg-faka](https://github.com/lizhipay/acg-faka) 与 [new-api](https://github.com/QuantumNous/new-api)。

V1 接口下单并使用本地二维码收银时，优先采用网关下单响应中的 `money` 作为实付与收款核验金额；未返回该字段时沿用原金额。金额必须为正数且最多两位小数，空值、`null` 或非法金额会使下单失败。商品标价与到账权益保持订单快照中的值。详见 [接口说明](docs/interface.md)。
