// ⚠️ 片段：不能单独运行。它依赖分步 ① 拼好的 text 和分步 ② 的 sendReply 函数。
//
// ========== 调用协议端接口（以禁言为例）==========
//
// 通式（记牢）：
//   await ctx.actions.call(接口名, 参数对象)
//
//   ctx              = 框架给的上下文
//   ctx.actions      = 「可以调协议接口」的入口
//   call             = 调用
//   接口名（action） = 字符串，来自 OneBot11，例如 'set_group_ban'
//   参数对象（params）= 这个接口要的字段，键名也来自协议，不能乱改
//
// 正式插件还可写成：
//   ctx.actions.call(接口名, 参数, ctx.adapterName, ctx.pluginManager?.config)
// 教程里两参就够。
//
// —— 禁言接口 set_group_ban ——
//   group_id = 在哪个群禁言
//   user_id  = 禁谁（QQ 号）
//   duration = 禁多久（秒）；0 = 解除禁言
//
// 前提：只能在群聊用；机器人账号要有群管/禁言权限。
// 指令格式（纯文字，空格分开）：禁言 QQ号 秒数
// 例：禁言 123456789 60

// trim() = 去掉首尾空格
// split(/\s+/) = 按空白（空格/制表符等）拆成多段
const parts = text.trim().split(/\s+/);

// parts[0] = 第一段，应该是「禁言」
// parts[1] = QQ 号字符串
// parts[2] = 秒数字符串
// length >= 3 = 至少有三段
if (parts.length === 3 && parts[0] === '禁言') {
  const qq = Number(parts[1]);
  const seconds = Number(parts[2]);

  if (event.message_type !== 'group') {
    // 先判场景：私聊里 sender.role 通常为 undefined，不能先报权限错误
    await sendReply(ctx, event, '禁言只能在群里用');
  } else if (!Number.isInteger(qq) || qq <= 0 || !Number.isInteger(seconds) || seconds < 0) {
    // 只接受非负整数：拦住 禁言 123 -1 / 禁言 123 1.5 / 禁言 abc 10
    await sendReply(ctx, event, '格式：禁言 QQ号 秒数（QQ 号为正整数，秒数为非负整数，0 表示解除）');
  } else {
    // 权限校验：只有群主 / 管理员才能指挥机器人禁言——能动用的刀，先教刀背朝哪
    // event.sender.role：'owner' 群主 / 'admin' 管理员 / 'member' 普通成员
    const role = event.sender && event.sender.role;
    if (role !== 'owner' && role !== 'admin') {
      await sendReply(ctx, event, '只有群主或管理员才能让我禁言');
    } else {
      // 真正调用协议端禁言接口
      // ⚠️ 成功 → 返回接口的 data；失败（没权限 / 连接断了 / 超时）→ 抛错
      //    所以必须 try / catch，否则失败时你什么都看不到
      try {
        await ctx.actions.call('set_group_ban', {
          group_id: event.group_id,
          user_id: qq,
          duration: seconds,
        });

        if (seconds === 0) {
          await sendReply(ctx, event, `已解除禁言：${qq}`);
        } else {
          await sendReply(ctx, event, `已禁言 ${qq} ${seconds} 秒`);
        }
      } catch (err) {
        // err.message 里就是失败原因（例如机器人没有禁言权限）
        const msg = err && err.message ? err.message : String(err);
        await sendReply(ctx, event, `操作失败：${msg}`);
      }
    }
  }
}
