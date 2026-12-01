const {
  joinVoiceChannel,
  getVoiceConnection,
  VoiceConnectionStatus,
  entersState,
} = require('@discordjs/voice');

const {
  EmbedBuilder,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

const logger = require('../utils/logger');
const bootSummary = require('../utils/bootSummary');
const features = require('../utils/features');
const { isPublicMode } = require('../utils/publicMode');

// STT、AI、TTS 都是選用模組，而且 sttHandler、aiHandler 會反過來載入這裡，
// 所以一律在函式裡透過登錄表取得（不可以在最上層呼叫 features.get）。
// 模組停用時 features.get 回傳 null。
const stt = () => features.get('stt');
const ai  = () => features.get('ai');
const tts = () => features.get('tts');
const rec = () => features.get('voiceRecord');

const { isOwner } = require('../utils/config');
const embedColors = require('../utils/embedColors');

const STT_UNAVAILABLE_MESSAGE = '❌ 語音辨識未啟用（未設定 GROQ_API_KEY 或 FEATURES 未包含 stt）';

// 改用 audioManager 統一管理靜音層
const {
  startSilenceLayer,
  stopSilenceLayer,
  cleanupGuild,
  getActiveLayer,
} = require('./audioManager');

// 閒置監控：/voice leave 時必須一併停止，否則 setInterval 會永久空跑（記憶體洩漏）
const voiceMonitor = require('./musicplayer/voiceActivityMonitor');

// ── 全域 Map ─────────────────────────────────────────────
const silenceTimers   = new Map();
const sttActiveGuilds = new Map();

// heyjqn 防狂點
const manualGuildLocks   = new Map(); // guildId -> boolean
const manualUserCooldown = new Map(); // `${guildId}:${userId}` -> timestamp

const HEYJQN_USER_COOLDOWN_MS = parseInt(process.env.HEYJQN_USER_COOLDOWN_MS || '4000', 10);
const HEYJQN_BTN_TTL_MS       = parseInt(process.env.HEYJQN_BTN_TTL_MS || String(15 * 60 * 1000), 10);

// joinVoiceChannel 會沿用同伺服器現有的連線，監聽器要以「連線」為單位只掛一次
const wiredConnections   = new WeakSet();
const watchedConnections = new WeakSet();

// interactionCreate 防重複註冊
let heyjqnBound      = false;
let silenceMenuBound = false;
let recInitialized   = false;

// ── heyjqn 按鈕工具 ───────────────────────────────────────
function buildHeyJqnButton(guildId, disabled = false) {
  const ts = Date.now();
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`heyjqn_record:${guildId}:${ts}`)
      .setLabel('🎙️ 開始手動錄音')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled)
  );
}

function parseHeyJqnCustomId(customId) {
  const [prefix, gid, ts] = customId.split(':');
  return { prefix, gid, ts: Number(ts || 0) };
}

// ── /silence 選單工具 ─────────────────────────────────────
function buildSilenceMenu(guildId) {
  const isSilence  = getActiveLayer(guildId) === 'silence';
  const hasPending = silenceTimers.has(guildId);

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`silence_menu:${guildId}`)
      .setPlaceholder('請選擇靜音防踢操作...')
      .addOptions(
        new StringSelectMenuOptionBuilder()
          .setLabel('開始靜音防踢')
          .setDescription('立即播放靜音音頻，防止 Bot 被踢出頻道')
          .setValue('start')
          .setEmoji('🔇')
          .setDefault(isSilence),
        new StringSelectMenuOptionBuilder()
          .setLabel('停止靜音防踢')
          .setDescription('停止播放靜音音頻')
          .setValue('stop')
          .setEmoji('⏹️'),
        new StringSelectMenuOptionBuilder()
          .setLabel('自動靜音（5 分鐘後）')
          .setDescription(hasPending ? '⏳ 計時器已設置中，點此重設' : '設置計時器，5 分鐘後自動開始靜音防踢')
          .setValue('auto')
          .setEmoji('⏰')
          .setDefault(hasPending),
      )
  );
}

// ════════════════════════════════════════════════════════
//  語音連線與喚醒詞監聽（/voice 指令與管理面板共用）
// ════════════════════════════════════════════════════════

/**
 * 連線不論被誰 destroy（播放器自己的斷線處理、autojoin 重建…）都要清掉 STT 狀態，
 * 否則監聽器留在死連線上，重新加入後 /voice stt 開啟卻回「已在運行中」
 */
function watchConnectionDestroyed(connection, guildId) {
  if (watchedConnections.has(connection)) return;
  watchedConnections.add(connection);
  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (getVoiceConnection(guildId)) return; // 已有新連線，狀態屬於新連線
    stt()?.stopSTTListening(guildId);
    sttActiveGuilds.delete(guildId);
    manualGuildLocks.delete(guildId);
  });
}

/** 加入指定語音頻道（同伺服器已有連線時會直接移過去），等到連線就緒才回傳 */
async function joinChannel(voiceChannel) {
  const guildId = voiceChannel.guild.id;
  const connection = joinVoiceChannel({
    channelId:      voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf:       false,
    selfMute:       false,
  });

  watchConnectionDestroyed(connection, guildId);

  // 重複 /voice join 拿到的是同一條連線，不能每次都再疊一組監聽
  if (!wiredConnections.has(connection)) {
    wiredConnections.add(connection);

    connection.on(VoiceConnectionStatus.Ready, () => {
      logger.success('Voice', '語音連接已就緒');
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch (error) {
        // 播放器自己的斷線處理可能已先 destroy；重複 destroy 會丟例外並跳過下面的清理
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
          try { connection.destroy(); } catch {}
        }
        // 已經被重建成新連線就不能清掉新連線的狀態
        const current = getVoiceConnection(guildId);
        if (current && current !== connection) return;

        logger.warn('Voice', '語音連接已斷開');
        tts()?.stopTTS(guildId); // 正在播的 TTS 段落等不到 Idle，佇列要主動重置
        cleanupGuild(guildId);

        if (sttActiveGuilds.has(guildId)) {
          stt()?.stopSTTListening(guildId);
          sttActiveGuilds.delete(guildId);
        }

        manualGuildLocks.delete(guildId);
      }
    });
  }

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  } catch (err) {
    // 30 秒還沒連上就放棄：留著這條連線，之後的 /voice、播放、TTS 都會沿用它而沒有聲音
    try { connection.destroy(); } catch {}
    cleanupGuild(guildId);
    throw err;
  }
  logger.success('Voice', `已加入語音頻道：${voiceChannel.name} (${voiceChannel.guild.name})`);
  return connection;
}

/** 離開語音頻道並清掉這個伺服器的所有語音狀態；不在語音頻道時回傳 false */
function leaveGuild(guild) {
  const guildId    = guild.id;
  const connection = getVoiceConnection(guildId);
  if (!connection) return false;

  tts()?.stopTTS(guildId); // 正在播的 TTS 段落等不到 Idle，不重置的話重新加入後 TTS 永遠排隊不播
  cleanupGuild(guildId);

  // ★ Bug 修正：先前這裡從未呼叫 stopMonitoring，導致 /voice leave 後
  //   voiceActivityMonitor 的 60 秒 setInterval 與 speaking 監聽器繼續在背景空跑，
  //   直到程序重啟才會被清除（記憶體洩漏）。
  voiceMonitor.stopMonitoring(guildId);

  if (silenceTimers.has(guildId)) {
    clearTimeout(silenceTimers.get(guildId));
    silenceTimers.delete(guildId);
  }

  // playback 是播放的基礎設施，音樂模組停用時也存在，不經過 unifiedQueue/index
  require('./musicplayer/unifiedQueue/playback').stopAll(guildId);

  if (sttActiveGuilds.has(guildId)) {
    stt()?.stopSTTListening(guildId);
    sttActiveGuilds.delete(guildId);
  }

  manualGuildLocks.delete(guildId);

  connection.destroy();

  logger.info('Voice', `👋 已離開語音頻道 (${guild.name})`);
  return true;
}

/** 喚醒詞的轉錄頻道：優先用名為「語音轉錄」的文字頻道 */
function findTranscriptChannel(guild) {
  return guild.channels.cache.find(ch => ch.name === '語音轉錄' && ch.isTextBased()) || null;
}

/**
 * 語音對話的 AI 工具（點歌、分帳…）只在 STT 語音辨識（喚醒詞，/voice stt 開啟）開啟時啟用；
 * 只用錄音按鈕（/voice record-button）而沒開 STT 時不帶工具，語音只聊天不動作。
 */
function voiceToolCtx(guildId, opts) {
  if (!sttActiveGuilds.has(guildId)) return null;
  return features.get('aiTools')?.contextFrom('voice', opts) ?? null;
}

/**
 * 朗讀語音對話的 AI 回覆；TTS 模組停用時視同不朗讀（回傳 null）
 * @returns {Promise<{success: boolean, reason?: string}|null>}
 */
function speakReply(guildId, text) {
  const ttsModule = tts();
  return ttsModule ? ttsModule.playTTS(guildId, text) : Promise.resolve(null);
}

function isWakeWordActive(guildId) {
  return sttActiveGuilds.has(guildId);
}

/**
 * 開始喚醒詞監聽，轉錄結果與 AI 回覆送到 textChannel
 * @returns {'started'|'already'|'no_connection'|'unavailable'} unavailable：STT 模組沒有啟用
 */
function startWakeWord(guild, textChannel) {
  if (!features.isEnabled('stt')) return 'unavailable';
  const guildId    = guild.id;
  const connection = getVoiceConnection(guildId);
  if (!connection) return 'no_connection';
  if (sttActiveGuilds.has(guildId)) return 'already';

  watchConnectionDestroyed(connection, guildId);
  stt().startSTTListening(
    connection,
    guild,
    textChannel,
    async (userId, member, text, channel) => {
      try {
        // 只有 stt 為 on 才走得到這裡，而 stt 需要 ai，所以 ai() 一定存在
        const { text: aiReply, skipTTS } = await ai().getGeminiResponseVoice(userId, text, null, null, null, null, guildId, voiceToolCtx(guildId, { guild, member, channel, userId }), { textChannel: channel, member });
        await channel.send(`🤖 **機器鳥**：${aiReply}`);

        // 點歌等音樂操作不朗讀，免得蓋過剛點的歌
        if (!skipTTS) {
          const result = await speakReply(guildId, aiReply);
          if (result && !result.success) logger.warn('STT', `TTS 失敗：${result.reason}`);
        }
      } catch (err) {
        const { isQuotaError, quotaMessage } = require('./ai/aiQuota');
        if (isQuotaError(err)) {
          await channel.send(quotaMessage(err)).catch(() => {});
          return;
        }
        logger.error('STT Callback', '錯誤：', err.message);
        await channel.send('❌ 處理語音指令時發生錯誤');
      }
    }
  );

  sttActiveGuilds.set(guildId, true);
  return 'started';
}

/** 停止喚醒詞監聽；原本就沒在監聽時回傳 false */
function stopWakeWord(guildId) {
  if (!sttActiveGuilds.has(guildId)) return false;
  stt()?.stopSTTListening(guildId);
  sttActiveGuilds.delete(guildId);
  return true;
}

// ════════════════════════════════════════════════════════
//  /voice 單一指令，底下掛 join / leave / status /
//  stt(action: start/stop/status) / silence / record-button
//  STT 沒有啟用時不註冊 stt 群組和 record-button
// ════════════════════════════════════════════════════════

/**
 * 建立 /voice 指令。sttOn 時的呼叫順序必須和改成條件式之前完全相同，
 * 指令 JSON 才會一致（不一致的話開機會重新 PUT 全域指令）。
 */
function buildVoiceCommand(sttOn, recOn = false) {
  const builder = new SlashCommandBuilder()
    .setName('voice')
    .setDescription('語音頻道相關功能')
    .addSubcommand(sub => sub.setName('join').setDescription('讓 Bot 加入你目前所在的語音頻道'))
    .addSubcommand(sub => sub.setName('leave').setDescription('讓 Bot 離開語音頻道'))
    .addSubcommand(sub => sub.setName('status').setDescription('查看 Bot 目前的語音頻道狀態'));
  if (sttOn) {
    // 開／關合併成一條，留空查看狀態（和 /music idle、/timeannounce 一致）
    builder.addSubcommand(sub =>
      sub.setName('stt')
        .setDescription('喚醒詞語音辨識：開啟／關閉，留空則查看目前狀態')
        .addStringOption(opt =>
          opt.setName('action')
            .setDescription('選擇操作，留空則查看目前狀態')
            .addChoices(
              { name: '開啟', value: 'start' },
              { name: '關閉', value: 'stop' },
              { name: '查看狀態', value: 'status' },
            )
        )
    );
  }
  builder.addSubcommand(sub => sub.setName('silence').setDescription('管理靜音防踢功能'));
  if (sttOn) {
    builder.addSubcommand(sub => sub.setName('record-button').setDescription('發送手動錄音按鈕'));
  }
  // 分軌錄音（VOICE_RECORD=1 才有）放最後，沒開時指令 JSON 和以前一樣
  if (recOn) {
    builder.addSubcommand(sub =>
      sub.setName('recording')
        .setDescription('分軌錄音：頻道裡每個人各錄一份，留空則查看進度')
        .addStringOption(opt =>
          opt.setName('action')
            .setDescription('選擇操作，留空則查看目前狀態')
            .addChoices(
              { name: '開始', value: 'start' },
              { name: '結束', value: 'stop' },
              { name: '查看狀態', value: 'status' },
            )
        )
    );
  }
  return builder;
}

const voiceCommand = {
  // setupVoiceCommands 依 STT 是否啟用建立
  data: null,

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    switch (sub) {
      case 'stt':            return handleStt(interaction, interaction.options.getString('action') ?? 'status');
      case 'join':           return handleJoin(interaction);
      case 'leave':          return handleLeave(interaction);
      case 'status':         return handleStatus(interaction);
      case 'silence':        return handleSilenceCommand(interaction);
      case 'record-button':  return handleRecordButton(interaction);
      case 'recording':      return handleRecording(interaction, interaction.options.getString('action') ?? 'status');
    }
  }
};

// ── /voice join ──────────────────────────────────────────
async function handleJoin(interaction) {
      const voiceChannel = interaction.member?.voice?.channel;

      if (!voiceChannel) {
        return interaction.reply({
          content: '你要我去哪？',
          flags: MessageFlags.Ephemeral
        });
      }

      // 等連線就緒最多 30 秒，超過 3 秒互動就失效，要先 defer
      await interaction.deferReply();

      try {
        await joinChannel(voiceChannel);

        // STT 沒有啟用時 /voice stt、/voice record-button 都沒有註冊，不提示
        await interaction.editReply(features.isEnabled('stt')
          ? `✅ 已加入語音頻道：**${voiceChannel.name}**\n💡 可用 \`/voice stt action:開啟\`（喚醒詞）或 \`/voice record-button\`（按鈕手動錄音）`
          : `✅ 已加入語音頻道：**${voiceChannel.name}**`
        );

      } catch (error) {
        logger.error('Voice', '加入語音頻道時發生錯誤：', error);
        await interaction.editReply({ content: '❌ 加入語音頻道時發生錯誤' });
      }
}

// ── /voice leave ─────────────────────────────────────────
async function handleLeave(interaction) {
      if (!leaveGuild(interaction.guild)) {
        return interaction.reply({
          content: '你要我離開哪？Bot 目前不在語音頻道中',
          flags: MessageFlags.Ephemeral
        });
      }

      await interaction.reply('👋 已離開語音頻道');
}

// ── /voice status ────────────────────────────────────────
async function handleStatus(interaction) {
      const guildId    = interaction.guildId;
      const connection = getVoiceConnection(guildId);

      if (!connection) {
        return interaction.reply({
          content: '📢 Bot 目前不在任何語音頻道中',
          flags: MessageFlags.Ephemeral
        });
      }

      const channel     = interaction.guild.channels.cache.get(connection.joinConfig.channelId);
      const activeLayer = getActiveLayer(guildId);
      const isSttActive = sttActiveGuilds.has(guildId);
      const sttText = !features.isEnabled('stt') ? '⛔ 未啟用'
        : isSttActive ? '🎙️ 監聽中' : '⏸️ 未啟用';

      const layerText = {
        silence: '🔇 靜音防踢中',
        music:   '🎵 音樂播放中',
        tts:     '🔊 TTS 播放中',
      }[activeLayer] ?? '⏸️ 未啟用';

      await interaction.reply({ embeds: [
        new EmbedBuilder()
          .setColor(0x00FF00)
          .setTitle('🎤 語音頻道狀態')
          .addFields(
            { name: '頻道名稱', value: channel?.name || '未知', inline: true },
            { name: '連接狀態', value: connection.state.status, inline: true },
            { name: '頻道成員', value: `${channel?.members.size || 0} 人`, inline: true },
            { name: '音頻層',   value: layerText, inline: true },
            { name: 'STT 狀態', value: sttText, inline: true }
          )
          .setTimestamp()
      ]});
}

// ── /voice stt [action]（開啟／關閉／查看狀態） ──────────
async function handleStt(interaction, sub) {
      const guildId = interaction.guildId;

      if (sub === 'status') {
        if (!features.isEnabled('stt')) {
          return interaction.reply({ content: STT_UNAVAILABLE_MESSAGE, flags: MessageFlags.Ephemeral });
        }
        return interaction.reply({
          content: sttActiveGuilds.has(guildId)
            ? '🎙️ 喚醒詞語音辨識：**開啟中**\n用 `/voice stt action:關閉` 停止'
            : '⏸️ 喚醒詞語音辨識：**關閉**\n用 `/voice stt action:開啟` 啟動（Bot 要先在語音頻道）',
          flags: MessageFlags.Ephemeral
        });
      }

      if (sub === 'start') {
        // 公開模式：喚醒詞會監聽頻道裡所有人的聲音，限有「管理伺服器」權限的人開啟（關閉不限，任何人都能停止監聽）
        if (isPublicMode() && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
          return interaction.reply({
            content: '❌ 只有伺服器管理員可以開啟語音辨識，因為它會聽到頻道裡每個人的聲音。',
            flags: MessageFlags.Ephemeral,
          });
        }
        const sttTextChannel = findTranscriptChannel(interaction.guild) || interaction.channel;
        const result = startWakeWord(interaction.guild, sttTextChannel);

        // Discord 端可能還留著 STT 啟用時註冊的舊指令
        if (result === 'unavailable') {
          return interaction.reply({ content: STT_UNAVAILABLE_MESSAGE, flags: MessageFlags.Ephemeral });
        }

        if (result === 'no_connection') {
          return interaction.reply({
            content: '❌ Bot 尚未加入語音頻道，請先使用 `/voice join`',
            flags: MessageFlags.Ephemeral
          });
        }

        if (result === 'already') {
          return interaction.reply({
            content: '🎙️ STT 語音辨識已經在運行中',
            flags: MessageFlags.Ephemeral
          });
        }

        const targetChannelName = sttTextChannel.id === interaction.channel.id
          ? '此頻道'
          : `**#${sttTextChannel.name}**`;

        await interaction.reply(
          `🎙️ STT 語音辨識已啟動！\n📝 轉錄結果將發送至 ${targetChannelName}\n🗣️ 說 **hey taffy** 來呼叫我`
        );

      } else if (sub === 'stop') {
        if (!stopWakeWord(guildId)) {
          return interaction.reply({
            content: '❌ STT 語音辨識目前未在運行',
            flags: MessageFlags.Ephemeral
          });
        }

        await interaction.reply('⏹️ STT 語音辨識已停止');
      }
}

// ── /voice record-button（原 /heyjqn） ───────────────────
async function handleRecordButton(interaction) {
      // Discord 端可能還留著 STT 啟用時註冊的舊指令
      if (!features.isEnabled('stt')) {
        return interaction.reply({ content: STT_UNAVAILABLE_MESSAGE, flags: MessageFlags.Ephemeral });
      }

      const guildId    = interaction.guildId;
      const connection = getVoiceConnection(guildId);

      if (!connection) {
        return interaction.reply({
          content: '❌ Bot 尚未加入語音頻道，請先使用 `/voice join`',
          flags: MessageFlags.Ephemeral
        });
      }

      stt().ensureManualSession(connection, interaction.guild, interaction.channel, async (userId, member, text, channel) => {
        const { text: aiReply, skipTTS } = await ai().getGeminiResponseVoice(userId, text, null, null, null, null, guildId, voiceToolCtx(guildId, { guild: interaction.guild, member, channel, userId }), { textChannel: channel, member });
        await channel.send(`🤖 **機器鳥**：${aiReply}`);
        if (skipTTS) return; // 點歌等音樂操作不朗讀
        const ttsResult = await speakReply(guildId, aiReply);
        if (ttsResult && !ttsResult.success) {
          await channel.send(`⚠️ TTS 失敗：${ttsResult.reason}`);
        }
      });

      await interaction.reply({
        content: '✅ 已送出手動錄音按鈕',
        components: [buildHeyJqnButton(guildId, false)],
      });
}

// ── /voice recording [action]（分軌錄音） ────────────────
// 錄頻道裡每個真人（不含 Bot），每人錄滿目標分鐘數的有效聲音就停。
// 只有管理員自己用：不發公告、不私訊，檔案留在 data/recordings/<場次>/ 讓管理員到主機上拿
const REC_UNAVAILABLE_MESSAGE = '❌ 錄音功能沒有開啟（要在 Bot 設定 VOICE_RECORD=1）';

function canControlRecording(interaction) {
  if (isOwner(interaction.user.id)) return true;
  return !!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}

function formatMinutes(seconds) {
  return `${(seconds / 60).toFixed(1)} 分`;
}

/**
 * 錄音進度（Discord 指令和管理面板共用）；沒有在錄時回傳 null
 * users 依有效秒數由多到少；state：done 錄滿、recording 正在錄、away 不在頻道
 */
function recordingInfo(guildId) {
  const recorder = rec();
  const c = recorder?.getCampaign(guildId);
  if (!c) return null;
  const active = new Set(recorder.activeUserIds(guildId));
  return {
    id: c.id,
    folder: `data/recordings/${c.id}/`,
    startedAt: c.startedAt,
    attached: recorder.isAttached(guildId),
    targetSec: recorder.targetOf(c),
    users: Object.entries(c.users)
      .map(([id, u]) => ({
        id,
        name: u.name,
        effectiveSec: u.effectiveSec,
        keptSec: u.keptSec ?? 0,
        files: u.files.length,
        state: u.done ? 'done' : active.has(id) ? 'recording' : 'away',
      }))
      .sort((a, b) => b.effectiveSec - a.effectiveSec),
  };
}

/**
 * 開始錄音（Discord 指令和管理面板共用）：Bot 要已經在這個伺服器的語音頻道
 * @returns {'started'|'already'|'no_connection'|'unavailable'}
 */
function startGuildRecording(guildId, { starterId = null, targetMin = null } = {}) {
  if (!features.isEnabled('voiceRecord')) return 'unavailable';
  if (rec().getCampaign(guildId)) return 'already';
  if (!getVoiceConnection(guildId)) return 'no_connection';
  rec().startRecording({ guildId, starterId, targetMin });
  return 'started';
}

/** 結束錄音；沒有在錄時回傳 null */
async function stopGuildRecording(guildId) {
  const recorder = rec();
  if (!recorder?.getCampaign(guildId)) return null;
  const result = await recorder.stopRecording(guildId);
  const users = Object.values(result.users);
  return {
    id: result.id,
    folder: `data/recordings/${result.id}/`,
    users: users.length,
    files: users.reduce((n, u) => n + u.files.length, 0),
  };
}

/** 檢查這個語音頻道有沒有設 /autojoin 常駐（沒設的話 Bot 重啟後不會自己回來錄） */
function isPersistentChannel(guildId) {
  const channelId = getVoiceConnection(guildId)?.joinConfig?.channelId;
  const aj = features.get('autojoin')?.getAutoJoinConfig?.();
  return !!(aj?.enabled && channelId && aj.targetChannelId === channelId);
}

function buildRecordingStatus(guildId) {
  const info = recordingInfo(guildId);
  const target = info.targetSec;
  const days = ((Date.now() - info.startedAt) / 86400000).toFixed(1);
  const mark = { done: '✅', recording: '🎙️', away: '⏸️' };
  const rows = info.users.map(u =>
    `${mark[u.state]} ${u.name}：${formatMinutes(Math.min(u.effectiveSec, target))} / ${formatMinutes(target)}`);
  return new EmbedBuilder()
    .setColor(embedColors.NEUTRAL)
    .setTitle('🎙️ 分軌錄音中')
    .setDescription([
      info.attached ? `已錄 ${days} 天` : `已錄 ${days} 天・⚠️ Bot 不在語音頻道，回到頻道後會接著錄`,
      `檔案：\`${info.folder}\``,
      '',
      ...(rows.length ? rows : ['還沒有錄到任何人']),
    ].join('\n'))
    .setFooter({ text: '✅ 錄滿　🎙️ 正在錄　⏸️ 不在頻道' });
}

// 回覆一律只有下指令的人看得到
const ephemeral = (interaction, payload) =>
  interaction.reply({ ...(typeof payload === 'string' ? { content: payload } : payload), flags: MessageFlags.Ephemeral });

async function handleRecording(interaction, action) {
  if (!features.isEnabled('voiceRecord')) return ephemeral(interaction, REC_UNAVAILABLE_MESSAGE);
  const guildId = interaction.guildId;
  const campaign = rec().getCampaign(guildId);

  if (action === 'status') {
    if (!campaign) return ephemeral(interaction, '⏸️ 目前沒有在錄音。用 `/voice recording action:開始` 開始');
    return ephemeral(interaction, { embeds: [buildRecordingStatus(guildId)] });
  }

  if (!canControlRecording(interaction)) {
    return ephemeral(interaction, '❌ 只有 Bot 擁有者或伺服器管理員可以開始或結束錄音');
  }

  if (action === 'stop') {
    const result = await stopGuildRecording(guildId);
    if (!result) return ephemeral(interaction, '❌ 目前沒有在錄音');
    return ephemeral(interaction, result.files
      ? `⏹️ 錄音已結束：${result.users} 人、${result.files} 個檔案，在 \`${result.folder}\``
      : '⏹️ 錄音已結束，沒有錄到任何聲音');
  }

  // start
  if (campaign) return ephemeral(interaction, '🎙️ 已經在錄音了，用 `/voice recording` 查看進度');

  let connection = getVoiceConnection(guildId);
  const userChannel = interaction.member?.voice?.channel;
  if (!connection && !userChannel) return ephemeral(interaction, '❌ 請先進語音頻道，再開始錄音');

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    if (!connection) connection = await joinChannel(userChannel);
    startGuildRecording(guildId, { starterId: interaction.user.id });
    const info = recordingInfo(guildId);
    await interaction.editReply([
      `🎙️ 開始錄音：頻道裡每個人錄滿 ${formatMinutes(info.targetSec)}有效聲音就停`,
      `檔案在 \`${info.folder}\``,
      // Bot 重啟或斷線後要回到頻道才會接著錄；沒設常駐（/autojoin）時提醒一句
      ...(isPersistentChannel(guildId) ? [] : ['⚠️ 這個頻道沒有設定 `/autojoin` 常駐，Bot 重啟後不會自己回來錄']),
    ].join('\n'));
  } catch (err) {
    logger.error('VoiceRecord', '開始錄音失敗：', err);
    await interaction.editReply({ content: '❌ 開始錄音失敗，請稍後再試' }).catch(() => {});
  }
}

// ── /voice silence（選單式） ─────────────────────────────
async function handleSilenceCommand(interaction) {
      const guildId    = interaction.guildId;
      const connection = getVoiceConnection(guildId);

      if (!connection) {
        return interaction.reply({
          content: '❌ Bot 必須先加入語音頻道才能使用靜音功能，請先使用 `/voice join`',
          flags: MessageFlags.Ephemeral,
        });
      }

      const activeLayer = getActiveLayer(guildId);
      const layerText = {
        silence: '🔇 靜音防踢中',
        music:   '🎵 音樂播放中',
        tts:     '🔊 TTS 播放中',
      }[activeLayer] ?? '⏸️ 未啟用';

      await interaction.reply({
        content: `🔇 **靜音防踢管理**\n目前音頻層：**${layerText}**\n\n請從下方選單選擇操作：`,
        components: [buildSilenceMenu(guildId)],
        flags: MessageFlags.Ephemeral,
      });
}

// ════════════════════════════════════════════════════════
//  setupVoiceCommands：註冊合併後的 /voice 指令 + 按鈕/選單監聽
// ════════════════════════════════════════════════════════
function setupVoiceCommands(client) {
  const sttOn = features.isEnabled('stt');
  const recOn = features.isEnabled('voiceRecord');
  voiceCommand.data = buildVoiceCommand(sttOn, recOn);
  client.commands.set(voiceCommand.data.name, voiceCommand);

  // ── 分軌錄音（VOICE_RECORD=1 才啟用）：載入上次的進度接著錄 ──
  if (recOn && !recInitialized) {
    recInitialized = true;
    rec().init(client);
  }

  // ── interactionCreate: silence 選單（防重複註冊）──────
  if (!silenceMenuBound) {
    silenceMenuBound = true;

    client.on('interactionCreate', async (interaction) => {
      if (!interaction.isStringSelectMenu()) return;
      if (!interaction.customId.startsWith('silence_menu:')) return;

      const guildId  = interaction.customId.split(':')[1];
      const selected = interaction.values[0];

      // ── start ───────────────────────────────────────
      if (selected === 'start') {
        const connection = getVoiceConnection(guildId);
        if (!connection) {
          return interaction.update({ content: '❌ Bot 不在語音頻道，請先使用 `/voice join`', components: [] });
        }
        if (getActiveLayer(guildId) === 'silence') {
          return interaction.update({
            content: '🔇 靜音音頻已經在播放中',
            components: [buildSilenceMenu(guildId)],
          });
        }

        startSilenceLayer(guildId);
        // 音樂 / TTS 播放中時靜音層只是待命，等目前播放結束才接手
        await interaction.update({
          content: getActiveLayer(guildId) === 'silence'
            ? '🔇 **已開始播放靜音音頻**，防止被踢出頻道'
            : '🔇 **已開啟靜音防踢**，目前的播放結束後會改播靜音音頻',
          components: [buildSilenceMenu(guildId)],
        });
      }

      // ── stop ────────────────────────────────────────
      else if (selected === 'stop') {
        // 音樂 / TTS 播放中時靜音層可能在背景待命，也要能停掉，否則播放結束後又會接手
        if (!getActiveLayer(guildId)) {
          return interaction.update({
            content: '❌ 目前沒有播放靜音音頻',
            components: [buildSilenceMenu(guildId)],
          });
        }

        stopSilenceLayer(guildId);
        await interaction.update({
          content: '⏹️ **已停止播放靜音音頻**',
          components: [buildSilenceMenu(guildId)],
        });
      }

      // ── auto ────────────────────────────────────────
      else if (selected === 'auto') {
        const connection = getVoiceConnection(guildId);
        if (!connection) {
          return interaction.update({ content: '❌ Bot 不在語音頻道，請先使用 `/voice join`', components: [] });
        }

        if (silenceTimers.has(guildId)) {
          clearTimeout(silenceTimers.get(guildId));
        }

        const timer = setTimeout(() => {
          const conn = getVoiceConnection(guildId);
          if (conn && getActiveLayer(guildId) !== 'silence') {
            startSilenceLayer(guildId);
            logger.info('Voice', `🔇 自動開始播放靜音音頻 (guildId: ${guildId})`);
          }
          silenceTimers.delete(guildId);
        }, 5 * 60 * 1000);

        silenceTimers.set(guildId, timer);
        await interaction.update({
          content: '⏰ **已設置自動靜音模式**，5 分鐘後將自動開始播放靜音音頻',
          components: [buildSilenceMenu(guildId)],
        });
      }
    });
  }

  // ── interactionCreate: heyjqn 按鈕（防重複註冊；STT 沒有啟用時不註冊）──
  if (sttOn && !heyjqnBound) {
    heyjqnBound = true;

    client.on('interactionCreate', async (interaction) => {
      if (!interaction.isButton()) return;
      if (!interaction.customId.startsWith('heyjqn_record:')) return;

      if (!features.isEnabled('stt')) {
        return interaction.reply({ content: STT_UNAVAILABLE_MESSAGE, flags: MessageFlags.Ephemeral });
      }

      const guildId    = interaction.guildId;
      const userId     = interaction.user.id;
      const connection = getVoiceConnection(guildId);

      if (!connection) {
        return interaction.reply({
          content: '❌ Bot 不在語音頻道，請先 `/voice join`',
          flags: MessageFlags.Ephemeral
        });
      }

      if (!interaction.member?.voice?.channel) {
        return interaction.reply({
          content: '❌ 你必須先在語音頻道內',
          flags: MessageFlags.Ephemeral
        });
      }

      // TTL 檢查
      const { ts } = parseHeyJqnCustomId(interaction.customId);
      if (ts > 0 && Date.now() - ts > HEYJQN_BTN_TTL_MS) {
        return interaction.reply({
          content: '⌛ 這顆按鈕已過期，請重新使用 `/voice record-button`',
          flags: MessageFlags.Ephemeral
        });
      }

      // user cooldown
      const cdKey       = `${guildId}:${userId}`;
      const now         = Date.now();
      const availableAt = manualUserCooldown.get(cdKey) || 0;
      if (now < availableAt) {
        const left = ((availableAt - now) / 1000).toFixed(1);
        return interaction.reply({
          content: `⏳ 請 ${left}s 後再試`,
          flags: MessageFlags.Ephemeral
        });
      }

      // guild lock
      if (manualGuildLocks.get(guildId)) {
        return interaction.reply({
          content: '🎙️ 目前有人在錄音，請稍候',
          flags: MessageFlags.Ephemeral
        });
      }

      manualGuildLocks.set(guildId, true);
      manualUserCooldown.set(cdKey, now + HEYJQN_USER_COOLDOWN_MS);

      const disabledRow = new ActionRowBuilder().addComponents(
        ButtonBuilder.from(interaction.component).setDisabled(true)
      );

      let updatedMainMessage = false;

      try {
        // 1) 先 disable（避免視覺連點）
        await interaction.update({
          content: '🎙️ 錄音中...（按鈕暫時鎖定）',
          components: [disabledRow],
        });
        updatedMainMessage = true;

        await interaction.followUp({
          content: '🎤 已開始錄音，請說話',
          flags: MessageFlags.Ephemeral
        });

        // 2) 確保手動 Session
        stt().ensureManualSession(connection, interaction.guild, interaction.channel, async (uid, member, text, channel) => {
          const { text: aiReply, skipTTS } = await ai().getGeminiResponseVoice(uid, text, null, null, null, null, guildId, voiceToolCtx(guildId, { guild: interaction.guild, member, channel, userId: uid }), { textChannel: channel, member });
          await channel.send(`🤖 **機器鳥**：${aiReply}`);
          if (skipTTS) return; // 點歌等音樂操作不朗讀
          const ttsResult = await speakReply(guildId, aiReply);
          if (ttsResult && !ttsResult.success) {
            await channel.send(`⚠️ TTS 失敗：${ttsResult.reason}`);
          }
        });

        // 3) 執行錄音流程
        await stt().manualRecordOnce(guildId, userId, interaction.member, interaction.channel);

      } catch (err) {
        logger.error('heyjqn', '按鈕流程錯誤:', err);
        await interaction.followUp({
          content: `❌ 手動錄音失敗：${err.message}`,
          flags: MessageFlags.Ephemeral
        }).catch(() => {});
      } finally {
        manualGuildLocks.delete(guildId);

        // 4) 自動恢復按鈕可按 + 刷新 customId（延長有效期）
        if (updatedMainMessage) {
          try {
            await interaction.message.edit({
              content: '✅ 可再次點擊開始手動錄音',
              components: [buildHeyJqnButton(guildId, false)],
            });
          } catch (e) {
            logger.warn('heyjqn', '恢復按鈕失敗:', e.message);
          }
        }
      }
    });
  }

  // 依實際註冊的子指令組字串；全開時和以前的文字相同
  bootSummary.report('語音頻道 (/voice)', 'ok', (sttOn
    ? 'join / leave / stt / silence / record-button'
    : 'join / leave / status / silence') + (recOn ? ' / recording' : ''));
}

module.exports = {
  setupVoiceCommands,
  startSilenceAudio: startSilenceLayer,
  stopSilenceAudio:  stopSilenceLayer,
  // 管理面板
  joinChannel,
  leaveGuild,
  findTranscriptChannel,
  isWakeWordActive,
  startWakeWord,
  stopWakeWord,
  recordingInfo,
  startGuildRecording,
  stopGuildRecording,
  isPersistentChannel,
};