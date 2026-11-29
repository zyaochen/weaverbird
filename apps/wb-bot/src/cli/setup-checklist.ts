/** 飞书开放平台上必须手工完成的配置; 接口查不到, init / doctor 只能列出来让人核对. 与 apps/wb-bot/README.md 的权限表一致. */
export const FEISHU_SETUP_CHECKLIST = [
  '飞书开放平台 (open.feishu.cn) 上需要确认:',
  '  - 已开启「机器人」能力',
  '  - 权限: im:message、im:message.group_at_msg、im:resource',
  '  - 事件订阅方式: 使用长连接接收事件',
  '  - 事件: im.message.receive_v1 (接收消息)、card.action.trigger (卡片回调)',
  '  - 改完权限 / 事件后发布一个新版本',
  '  可选能力 (流式卡片、话题回复、撤回、云文档评论) 的权限见 apps/wb-bot/README.md.',
].join('\n');
