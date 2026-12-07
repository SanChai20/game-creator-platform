// A project's activity log (src/projects.ts logEvent) is written in English, once, as things happen. The console shows
// each entry's kind and its common details in the creator's language; a detail it does not know (a name, a reason
// someone typed) is shown as written.
import { t } from './lib';

const KINDS: Record<string, () => string> = {
  auto_hidden: () => t('Hidden from the store', '已从商店隐藏'),
  branch_created: () => t('Branch created', '已创建分支'),
  branch_deleted: () => t('Branch deleted', '已删除分支'),
  branch_updated: () => t('Branch updated', '分支已更新'),
  change_merged: () => t('Change merged', '变更已合并'),
  change_opened: () => t('Change opened', '已提交变更'),
  checkout: () => t('Checked out', '已检出'),
  content_flagged: () => t('Content flagged', '内容被标记'),
  copy_flagged: () => t('Possible copy', '疑似复制'),
  coupon: () => t('Codes and keys', '折扣码和激活码'),
  cover: () => t('Cover', '封面'),
  cover_unreviewed: () => t('Cover not reviewed', '封面未审核'),
  created: () => t('Created', '已创建'),
  data_deleted: () => t('Data deleted', '数据已删除'),
  data_set: () => t('Data changed', '数据已修改'),
  debug_opened: () => t('Debug browser', '调试浏览器'),
  deleted: () => t('Deleted', '已删除'),
  devlog: () => t('News', '动态'),
  export: () => t('Export', '导出'),
  feedback_added: () => t('Feedback', '反馈'),
  feedback_read: () => t('Feedback read', '反馈已读'),
  followers_told: () => t('Followers told', '已通知关注者'),
  graduated: () => t('Main store', '进入主商店'),
  invite_declined: () => t('Invite declined', '邀请被拒绝'),
  jam: () => t('Jam', '游戏节'),
  leaderboard_cleared: () => t('Leaderboard cleared', '排行榜已清空'),
  leaderboard_order: () => t('Leaderboard order', '排行榜排序'),
  listing_changed: () => t('Listing changed', '商店信息已修改'),
  member_invited: () => t('Member invited', '已邀请成员'),
  member_joined: () => t('Member joined', '成员已加入'),
  member_role: () => t('Member role', '成员角色'),
  metadata: () => t('Game details', '游戏信息'),
  offline: () => t('Offline', '已下线'),
  patch_notes: () => t('Patch notes', '更新说明'),
  player_report: () => t('Player report', '玩家举报'),
  playtest: () => t('Playtest', '试玩测试'),
  preview_requested: () => t('Preview requested', '已请求预览'),
  preview_retried: () => t('Checked again', '已重新检查'),
  protection: () => t('Protection', '保护规则'),
  publish_failed: () => t('Publish failed', '发布失败'),
  publish_requested: () => t('Publish requested', '已请求发布'),
  published: () => t('Published', '已发布'),
  pulled: () => t('Pulled', '已撤下'),
  release_waived: () => t('Rules waived', '规则已豁免'),
  removed: () => t('Removed', '已移除'),
  requirements: () => t('Requirements', '运行要求'),
  review_requested: () => t('Review requested', '已请求人工审核'),
  room_reset: () => t('Room reset', '房间已重置'),
  shelf: () => t('Shelf', '货架'),
  skill_price: () => t('Skill price', '技能价格'),
  skill_written: () => t('Build skill', '构建技能'),
  storage: () => t('Storage', '存储空间'),
  trial: () => t('Free trial', '免费试玩'),
  waiver_granted: () => t('Waiver granted', '已授予豁免'),
  waiver_revoked: () => t('Waiver revoked', '已撤销豁免'),
  wishlists_told: () => t('Wishlists told', '已通知愿望单玩家'),
  verified: () => t('Verified', '验证通过'),
  verify_failed: () => t('Verification failed', '验证未通过'),
};

/** The kind of an activity entry, in the creator's language. */
export const eventKind = (kind: string): string => KINDS[kind]?.() ?? String(kind).replace(/_/g, ' ');

const FIXED: Record<string, () => string> = {
  'Cover uploaded from the console': () => t('Cover uploaded from the console', '已在控制台上传封面'),
  'Uploaded from the console': () => t('Uploaded from the console', '已在控制台上传'),
  'Taken offline': () => t('Taken offline', '已下线'),
  'Published by an admin': () => t('Published by an admin', '由管理员发布'),
  'Compatibility requirements declared': () => t('Compatibility requirements declared', '已声明兼容性要求'),
  'Exported as a YouTube Playables package': () => t('Exported as a YouTube Playables package', '已导出为 YouTube Playables 包'),
  'A key was redeemed': () => t('A key was redeemed', '有一个激活码被兑换'),
  'The verification browser could not run this version': () => t('The verification browser could not run this version', '验证浏览器无法运行这个版本'),
  'Players stuck with it: it moved from the New shelf to the main store.': () => t('Players stuck with it: it moved from the New shelf to the main store.', '玩家留存良好：已从新游戏货架进入主商店。'),
  'Build skill shared for free': () => t('Build skill shared for free', '构建技能已免费分享'),
};

/** The detail of an activity entry: translated when it is one the platform writes, otherwise as written. */
export function eventDetail(detail: string | null | undefined): string {
  if (!detail) return '';
  if (FIXED[detail]) return FIXED[detail]();
  let m: RegExpMatchArray | null;
  if ((m = detail.match(/^Version (\d+) is live$/))) return t('Version {n} is live', '版本 {n} 已上线', { n: m[1] });
  if ((m = detail.match(/^Cover \(([^)]+)\) changed after release with no content review available$/))) return t('Cover ({lang}) changed after release with no content review available', '发布后更换了封面（{lang}），当前无法进行内容审核', { lang: m[1] });
  if ((m = detail.match(/^Checked again \((\d+) of (\d+)\)$/))) return t('Checked again ({n} of {total})', '已重新检查（第 {n} 次，共 {total} 次）', { n: m[1], total: m[2] });
  if ((m = detail.match(/^Playtest opened: (.+) \(preview v(\d+)\)$/s))) return t('Playtest opened: {title} (preview v{v})', '已开启试玩测试：{title}（预览 v{v}）', { title: m[1], v: m[2] });
  if ((m = detail.match(/^Storage request approved: (.+)$/))) return t('Storage request approved: {size}', '存储空间申请已批准：{size}', { size: m[1] });
  if ((m = detail.match(/^Build skill priced at (.+)$/))) return t('Build skill priced at {price}', '构建技能定价为 {price}', { price: m[1] });
  if ((m = detail.match(/^Listing changed after release: (.+)$/))) return t('Listing changed after release: {fields}', '发布后修改了商店信息：{fields}', { fields: m[1] });
  if ((m = detail.match(/^Game metadata declared: (.+)$/))) return t('Game metadata declared: {fields}', '已声明游戏信息：{fields}', { fields: m[1] });
  return detail;
}

const STAGES: Record<string, () => string> = {
  'Queued': () => t('Queued', '排队中'),
  'Copying files': () => t('Copying files', '正在复制文件'),
  'Deploying the preview Worker': () => t('Deploying the preview', '正在部署预览'),
  'Waiting for the preview Worker to answer': () => t('Waiting for the preview to answer', '正在等待预览响应'),
  'Running the game in a browser': () => t('Running the game in a browser', '正在浏览器中运行游戏'),
  "Comparing with other creators' games": () => t("Comparing with other creators' games", '正在与其他创作者的游戏比对'),
};
/** A version's current step while it is checked (src/pipeline.ts), in the creator's language. */
export const stageText = (s: string | null | undefined): string => (s ? STAGES[s]?.() ?? s : '');
