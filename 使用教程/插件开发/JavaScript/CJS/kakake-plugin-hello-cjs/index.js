// ========== 加载时 ==========
// module.exports = 把东西交出去给框架（CommonJS 的写法，对应 ESM 的 export）
// 下面最后一行把 plugin_init / plugin_onmessage 一起交出去，框架靠名字找到它们
// async = 函数里可能要 await 等待
// ctx = 上下文（工具箱）：logger、actions 等都在里面
async function plugin_init(ctx) {
  // logger.info = 往日志里打一行说明文字
  ctx.logger.info('你好示例插件（CJS 版）已加载');
}

// ========== 小工具：从 JSON 消息段里取出纯文字 ==========
// function = 定义可反复调用的步骤
// event = 当前消息事件；event.message = 消息段数组
// 千万不要用 raw_message，也不要解析 [CQ:...]
function getText(event) {
  // let = 可改的变量；text = 拼好的纯文字
  let text = '';
  // Array.isArray = 是不是数组；不是就用空数组
  const parts = Array.isArray(event.message) ? event.message : [];

  // for…of = 逐段查看
  for (const part of parts) {
    // type === 'text' = 这一段是纯文字；data.text = 文字内容
    if (part && part.type === 'text' && part.data && part.data.text) {
      text = text + String(part.data.text);
    }
  }

  // @ 机器人时文本段常带前导空格，统一 trim 后再交给指令匹配
  return text.trim();
}

// ========== 小工具：用 JSON 消息段发一句话 ==========
// ctx.actions.call(接口名, 参数) = 调协议端接口
// send_group_msg / send_private_msg = 发群消息 / 发私聊
// 不要把 CQ 码字符串塞进 message
async function sendReply(ctx, event, text) {
  // 要发送的内容：一条 type 为 text 的消息段
  const message = [
    {
      type: 'text',
      data: {
        text: text,
      },
    },
  ];

  // message_type === 'group' = 群聊；group_id = 群号
  if (event.message_type === 'group') {
    await ctx.actions.call('send_group_msg', {
      group_id: event.group_id,
      message: message,
    });
  }

  // 'private' = 私聊；user_id = 对方 QQ
  if (event.message_type === 'private') {
    await ctx.actions.call('send_private_msg', {
      user_id: event.user_id,
      message: message,
    });
  }
}

// ========== 收到消息时 ==========
// plugin_onmessage = 有人发消息时框架调用
async function plugin_onmessage(ctx, event) {
  // —— 自检：协议端若上报 CQ 字符串（不是数组），取文字会得到空串、指令会全部失效 ——
  if (typeof event.message === 'string') {
    ctx.logger.warn('当前连接上报的是 CQ 字符串，请在协议端把消息上报格式改成数组（array）');
  }

  try {
    // —— 取出对方文字（JSON 消息段）；getText 已 trim ——
    const text = getText(event);

    // —— 精准匹配：你好（=== = 一模一样）——
    if (text === '你好') {
      await sendReply(ctx, event, '你好呀');
    }

    // —— 精准匹配：帮助 ——
    if (text === '帮助') {
      await sendReply(
        ctx,
        event,
        '可用指令：你好、帮助、ping；群聊还可：禁言 QQ号 秒数',
      );
    }

    // —— 精准匹配：ping ——
    if (text === 'ping') {
      await sendReply(ctx, event, 'pong');
    }

    // —— 调用协议接口：禁言（set_group_ban）——
    // 格式：禁言 QQ号 秒数；秒数为 0 = 解除；仅群聊；机器人需有管权限
    // trim = 去首尾空格；split(/\s+/) = 按空白拆段
    const banParts = text.trim().split(/\s+/);
    if (banParts.length === 3 && banParts[0] === '禁言') {
      const qq = Number(banParts[1]);
      const seconds = Number(banParts[2]);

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
          // 调用接口要 try / catch：
          // 成功 = 拿到接口返回的 data；失败（没权限、连接断了、超时）= 抛错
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
            // err 里就是失败原因，例如机器人没有禁言权限
            const msg = err && err.message ? err.message : String(err);
            await sendReply(ctx, event, `操作失败：${msg}`);
          }
        }
      }
    }
  } catch (err) {
    // 整体兜底：sendReply 或任何一步抛错都记进日志，不让异常无声消失在宿主里
    const msg = err && err.message ? err.message : String(err);
    ctx.logger.error('处理消息失败：' + msg);
  }
}

// ========== 交给框架 ==========
// 必须写成一个**字面量对象**，名字要一眼能看出来（框架靠名字认钩子）
// 不要写成 module.exports = api 这种运行时拼装的形式（虽然宿主兼容层也认，但没必要冒险）
module.exports = {
  plugin_init,
  plugin_onmessage,
};
