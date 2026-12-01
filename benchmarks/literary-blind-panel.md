# 文学质量匿名对照实验

该工具与生产写稿、审稿流程独立，不自动评价或改写作品。Core 编译完成后，可使用实际 Writer 输出开展多题材、多生成模型、多独立评审模型的配对实验。

## 实验材料

每个配对使用同一作者要求、已确立的前文、生成模型、采样设置与篇幅条件，明确唯一变化因素（例如探索式/规划式写作，或者文学记忆开启/关闭）。不同因素应分开实验。保存完整正文及原始生成请求。避免选取对某一实现特别有利的成功样本。推荐覆盖现实、悬疑、幻想、情感、喜剧和阴暗题材，并重复生成。

输入 JSON 是配对数组。每项包含 caseId、genre、writerModel、writerFamily、baseline、enhanced、brief。baseline 和 enhanced 为实际完整正文字符串；brief 包含 language（zh 或 en）、authorDirection、voiceAndCanon、previousProse，后两项可省略。writerFamily 指模型实际所属家族，不能把同一家族不同接入渠道伪装成独立模型。

## 执行

1. 运行 node benchmarks/literary-blind-panel.mjs prepare pairs.json panel-output，创建两个匿名评审包（位置互换）及私有分配表。不要把 allocation-private.json、生成请求或配对输入发送给评审者。
2. 为独立的不同家族评审模型分别准备配置 JSON，字段为 judgeId、model、family、baseUrl、apiKeyEnv。apiKeyEnv 是保存 API key 的环境变量名称，不是密钥本身。仅在明确同意外部调用与费用后，执行 node benchmarks/literary-blind-panel.mjs judge panel-output/panel-1.json judge-config.json judge-1.json。另一评审使用 panel-2.json。接口为 OpenAI 兼容 Chat Completions。
3. 人工评审同样可按结果结构填写：packetId、judgeId、judgeModel、judgeFamily、votes；每票有 id、preferred（A/B/tie/insufficient）、rationale、evidence（数组，每项 candidate 和 quote）。每项非 insufficient 结论须引用两篇正文的真实文字。不要向读者提示实验假设或处理组。
4. 运行 node benchmarks/literary-blind-panel.mjs report panel-output judge-1.json judge-2.json 汇总。只输出实际取得的偏好、平局、不足及分题材、模型统计；不自动将偏好折算成分数或质量提升百分比。无评审结果时状态是等待独立判断。

测试使用 node --test benchmarks/literary-blind-panel.test.mjs。独立家族标识由执行者据实提供；工具校验身份声明、引用及匿名材料哈希，但不能证明外部模型服务的真实身份。评审偏好不是客观文学质量定律；公开样本、模型设置与争议意见，允许人类读者进行复核。