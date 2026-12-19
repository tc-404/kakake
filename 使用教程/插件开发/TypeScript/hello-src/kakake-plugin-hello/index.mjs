async function plugin_init(ctx) {
  ctx.logger.info("你好示例插件已加载");
}
function getText(event) {
  let text = "";
  const parts = Array.isArray(event.message) ? event.message : [];
  for (const part of parts) {
    if (part && part.type === "text" && part.data && part.data.text) {
      text = text + String(part.data.text);
    }
  }
  return text.trim();
}
async function sendReply(ctx, event, text) {
  const message = [
    {
      type: "text",
      data: {
        text
      }
    }
  ];
  if (event.message_type === "group") {
    await ctx.actions.call("send_group_msg", {
      group_id: event.group_id,
      message
    });
  }
  if (event.message_type === "private") {
    await ctx.actions.call("send_private_msg", {
      user_id: event.user_id,
      message
    });
  }
}
async function plugin_onmessage(ctx, event) {
  if (typeof event.message === "string") {
    ctx.logger.warn("当前连接上报的是 CQ 字符串，请在协议端把消息上报格式改成数组（array）");
  }
  try {
    const text = getText(event);
    if (text === "你好") {
      await sendReply(ctx, event, "你好呀");
    }
    if (text === "帮助") {
      await sendReply(
        ctx,
        event,
        "可用指令：你好、帮助、ping；群聊还可：禁言 QQ号 秒数"
      );
    }
    if (text === "ping") {
      await sendReply(ctx, event, "pong");
    }
    const banParts = text.trim().split(/\s+/);
    if (banParts.length === 3 && banParts[0] === "禁言") {
      const qq = Number(banParts[1]);
      const seconds = Number(banParts[2]);
      if (event.message_type !== "group") {
        await sendReply(ctx, event, "禁言只能在群里用");
      } else if (!Number.isInteger(qq) || qq <= 0 || !Number.isInteger(seconds) || seconds < 0) {
        await sendReply(ctx, event, "格式：禁言 QQ号 秒数（QQ 号为正整数，秒数为非负整数，0 表示解除）");
      } else {
        const role = event.sender && event.sender.role;
        if (role !== "owner" && role !== "admin") {
          await sendReply(ctx, event, "只有群主或管理员才能让我禁言");
        } else {
          try {
            await ctx.actions.call("set_group_ban", {
              group_id: event.group_id,
              user_id: qq,
              duration: seconds
            });
            if (seconds === 0) {
              await sendReply(ctx, event, `已解除禁言：${qq}`);
            } else {
              await sendReply(ctx, event, `已禁言 ${qq} ${seconds} 秒`);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await sendReply(ctx, event, `操作失败：${msg}`);
          }
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.logger.error("处理消息失败：" + msg);
  }
}
export {
  plugin_init,
  plugin_onmessage
};
