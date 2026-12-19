# 等待回答时增量追加证据

在仓库根目录运行以下命令。测试使用临时 SQLite、固定研判和本地 Bridge 替身，不需要钉钉登录、模型或运行库。

```sh
pnpm exec vitest run tests/{collection,runtime,evals,work-followup,core-engine}.spec.ts -t 'mobile waiting|export evidence|verifies requester'
```

同目录的 `mobile-waiting-evidence.json` 是脱敏合成的原生 EvalCase。测试在临时目录将这份文件分别写为 `specs/mobile-waiting-evidence.json` 和 `cases/mobile-waiting-evidence.json`，通过 listCases、replayCase 和 scoreCase 读取、执行和计分。原生回放只有业务消息，无法表达一次消息的多次传输。三个测试层共用这份样本。

- collection 使用同一关联答复，分别走 at-me 后 218ms 补 all-group、反向到达及历史回填。比较已绑定的校验函数和持久化证明，验证撤权和引用冲突仍被拒绝。
- runtime 在正式消费模式创建工单并等待 DSH_QUESTION，预置原问题的工单归属。随后重复接收同一答复，核对入口决策、引用归属、消费记录、工单输入、模拟 Bridge 实际收到的提示词和待送队列。
- evals 从建单开始，模拟首批追加后进入 review，再收到下一批。固定研判引用整批时只允许四条送达，包括有依据的兼容性推测。固定 record 时只允许三条，推测留在记录中。逐条检查原会话实际发送次数、工单归属、无自动步骤和唯一工单。额外的账单导出测试覆盖跨事项、同群无关反馈和不可信发送者。

修复前的隔离复现中，正序补全后原校验函数返回 false，等待中的 record 批次没有把自测或机型答复送入执行会话。修复过程中还复现了一个回放计数错误，同一批追加的第一条被模拟发送两次。现在模拟执行器在事务提交后按工单统一取待送输入。

模拟研判验证路由和投递，不衡量线上模型的召回率。示例工作区 /work/relay 只供隔离测试使用。
