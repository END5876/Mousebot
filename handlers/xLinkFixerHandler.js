// handlers/xLinkFixerHandler.js
const { Events, PermissionsBitField } = require('discord.js');
const logger = require('../utils/logger');
const bootSummary = require('../utils/bootSummary');

// 匹配未被 <> 包住的 twitter.com / x.com 貼文連結
const X_LINK_REGEX = /(?<!<)https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)(\/[a-zA-Z0-9_]+\/status\/\d+(?:\?[^\s>]*)?)/gi;

// 可透過環境變數覆寫，例如 https://vxtwitter.com 或 https://fixupx.com
const FIX_DOMAIN = (process.env.X_FIX_DOMAIN || 'https://fxtwitter.com').replace(/\/+$/, '');

/**
 * 從訊息內容提取並轉換需要修復的 X/Twitter 貼文連結
 * @param {string} content
 * @returns {string[]}
 */
function extractFixedLinks(content) {
  const fixedLinks = [];
  let match;

  X_LINK_REGEX.lastIndex = 0;
  while ((match = X_LINK_REGEX.exec(content)) !== null) {
    // 去掉 ?s=20&t=... 等追蹤參數，避免預覽網址過長
    const pathOnly = match[1].split('?')[0];
    fixedLinks.push(`${FIX_DOMAIN}${pathOnly}`);
  }

  return [...new Set(fixedLinks)];
}

/**
 * 註冊 X/Twitter 連結預覽修復監聽器
 * @param {import('discord.js').Client} client
 */
function setupXLinkFixer(client) {
  client.on(Events.MessageCreate, async message => {
    // 忽略 Bot、系統訊息或空訊息
    if (message.author.bot || !message.content) return;

    const fixedLinks = extractFixedLinks(message.content);
    if (fixedLinks.length === 0) return;

    try {
      // 有「管理訊息」權限時，自動隱藏原本無法正常預覽的 Embed
      const canManage = message.guild
        ? message.channel.permissionsFor(client.user)?.has(PermissionsBitField.Flags.ManageMessages)
        : false;

      if (canManage) {
        await message.suppressEmbeds(true).catch(err => {
          logger.debug('XLinkFixer', `抑制原訊息預覽失敗：${err.message}`);
        });
      }

      // 靜音回覆修復後的連結，不 ping 原發送者
      await message.reply({
        content: fixedLinks.join('\n'),
        allowedMentions: { repliedUser: false },
      });
    } catch (error) {
      logger.error('XLinkFixer', `修復連結時發生錯誤：${error.message}`, error);
    }
  });

  bootSummary.report('X 連結預覽修復', 'ok', `已啟用（網域：${FIX_DOMAIN}）`);
}

module.exports = { setupXLinkFixer, extractFixedLinks };