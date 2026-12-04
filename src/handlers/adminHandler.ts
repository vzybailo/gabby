// Админ-команды в боте. Работают только для id из ADMIN_ID (можно несколько через запятую),
// для остальных пользователей бот на них просто не реагирует.
import TelegramBot from 'node-telegram-bot-api';
import { prisma } from '../lib/prisma.js';
import { escapeHtml } from '../utils/textUtils.js';
import {
    parseBroadcastOptions,
    countRecipients,
    describeSegment,
    sendBroadcastMessage
} from '../services/broadcastService.js';

const ADMIN_IDS = (process.env.ADMIN_ID || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

export function isAdmin(chatId: string | number): boolean {
    return ADMIN_IDS.includes(String(chatId));
}

export const ADMIN_COMMANDS: TelegramBot.BotCommand[] = [
    { command: 'stats', description: 'Админ: статистика' },
    { command: 'users', description: 'Админ: последние пользователи' },
    { command: 'user', description: 'Админ: карточка пользователя' },
    { command: 'premium', description: 'Админ: выдать Premium' },
    { command: 'revoke', description: 'Админ: снять Premium' },
    { command: 'ban', description: 'Админ: заблокировать' },
    { command: 'unban', description: 'Админ: разблокировать' },
    { command: 'broadcast', description: 'Админ: рассылка' },
    { command: 'broadcasts', description: 'Админ: список рассылок' },
    { command: 'admin', description: 'Админ: список команд' }
];

const ADMIN_HELP = `🛠 <b>Админ-команды</b>

/stats — общая статистика
/users [N] — последние N пользователей (по умолчанию 10)
/users &lt;текст&gt; — поиск по части @username
/user &lt;id | @username&gt; — карточка пользователя
/premium &lt;id | @username&gt; &lt;дней&gt; — выдать или продлить Premium
/revoke &lt;id | @username&gt; — снять Premium
/ban &lt;id | @username&gt; — заблокировать (бот перестанет отвечать)
/unban &lt;id | @username&gt; — разблокировать

📣 <b>Рассылка</b> — параметры в первой строке, текст со второй:
<code>/broadcast [кому] [когда] [app]
Текст сообщения</code>
кому: all (по умолчанию), free, premium, inactive 7
когда: сразу (по умолчанию), at 12:00, at 10.12 12:00, in 2h
app — добавить кнопку «Открыть приложение»
/broadcasts — последние рассылки, отмена запланированных`;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PREMIUM_DAYS = 3650;

function fmtDate(d: Date | null | undefined): string {
    if (!d) return '—';
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
}

function fmtDateTime(d: Date | null | undefined): string {
    if (!d) return '—';
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
}

function premiumActive(u: { isPremium: boolean; premiumUntil: Date | null }): boolean {
    return Boolean(u.isPremium && u.premiumUntil && u.premiumUntil > new Date());
}

function userLabel(u: { id: string; username: string | null }): string {
    return u.username ? `@${escapeHtml(u.username)} (<code>${u.id}</code>)` : `<code>${u.id}</code>`;
}

/** Ищет пользователя по числовому id или @username (также принимает ссылку t.me/username). */
async function findUser(ref: string | undefined) {
    if (!ref) return null;
    const clean = ref.trim().replace(/^https?:\/\/t\.me\//i, '');
    if (/^\d+$/.test(clean)) return prisma.user.findUnique({ where: { id: clean } });
    const username = clean.replace(/^@/, '');
    if (!username) return null;
    return prisma.user.findFirst({ where: { username: { equals: username, mode: 'insensitive' } } });
}

/**
 * Пользователь запускал бота, но записи в базе нет (например, /start упал при ошибке сервера).
 * Если Telegram знает этот чат по id — создаём запись, чтобы можно было выдать Premium.
 * Возвращает пользователя или точную причину, почему его не нашли.
 */
async function findOrCreateFromTelegram(bot: TelegramBot, ref: string | undefined): Promise<{ user: any; reason?: string }> {
    const existing = await findUser(ref);
    if (existing) return { user: existing };
    if (!ref) return { user: null, reason: 'Не указан пользователь.' };

    const clean = ref.trim().replace(/^https?:\/\/t\.me\//i, '');
    if (!/^\d+$/.test(clean)) {
        const name = escapeHtml(clean.replace(/^@/, ''));
        return {
            user: null,
            reason: `@${name} нет в базе бота. По @username Telegram не даёт ботам искать людей, поэтому ищем только среди тех, кто писал боту.\n\n` +
                `👉 Попросите пользователя отправить боту любое сообщение — после этого команда сработает. Или укажите его <b>числовой id</b>.`
        };
    }

    try {
        const chat = await bot.getChat(clean);
        if (chat.type !== 'private') return { user: null, reason: 'Этот id принадлежит группе или каналу, а не пользователю.' };
        const user = await prisma.user.create({ data: { id: String(chat.id), username: chat.username || null } });
        return { user };
    } catch (e: any) {
        const description = e?.response?.body?.description || e?.message || 'неизвестная ошибка';
        console.error(`Admin lookup getChat(${clean}) failed:`, description);
        return {
            user: null,
            reason: `Telegram не знает пользователя с id <code>${clean}</code> у этого бота (ответ: <i>${escapeHtml(description)}</i>).\n\n` +
                `Обычно так бывает, если:\n` +
                `• id неверный (лишняя или пропущенная цифра);\n` +
                `• пользователь запускал <b>другого</b> бота (например, DEV-версию), а не этого;\n` +
                `• пользователь заблокировал бота.\n\n` +
                `👉 Попросите его открыть этого бота и отправить любое сообщение — после этого команда сработает.`
        };
    }
}

const NOT_FOUND_HINT = `Пользователь не найден.

Возможные причины:
• у него нет @username в Telegram или он его сменил — ищите по <b>числовому id</b>;
• он ещё ни разу не писал боту после обновления (username сохраняется при сообщениях и /start).

Числовой id есть в /users. Если пользователь запускал бота, /premium по id найдёт его даже без записи в базе.`;

async function reply(bot: TelegramBot, chatId: string, text: string) {
    await bot.sendMessage(chatId, text, { parse_mode: 'HTML', disable_web_page_preview: true } as any);
}

async function cmdStats(bot: TelegramBot, chatId: string) {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - DAY_MS);
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);

    const [total, newDay, newWeek, activeDay, activeWeek, premium, banned, paid, words] = await Promise.all([
        prisma.user.count(),
        prisma.user.count({ where: { createdAt: { gte: dayAgo } } }),
        prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
        prisma.user.count({ where: { lastActivityAt: { gte: dayAgo } } }),
        prisma.user.count({ where: { lastActivityAt: { gte: weekAgo } } }),
        prisma.user.count({ where: { isPremium: true, premiumUntil: { gt: now } } }),
        prisma.user.count({ where: { isBanned: true } }),
        prisma.transaction.count({ where: { status: 'SUCCESS', provider: { not: 'ADMIN' } } }),
        prisma.vocabularyItem.count()
    ]);

    await reply(bot, chatId, `📊 <b>Статистика</b>

👥 Всего пользователей: <b>${total}</b>
🆕 Новые: <b>${newDay}</b> за сутки · <b>${newWeek}</b> за неделю
🔥 Активные: <b>${activeDay}</b> за сутки · <b>${activeWeek}</b> за неделю
💎 Premium сейчас: <b>${premium}</b> (включая пробный)
💳 Успешных оплат: <b>${paid}</b>
📚 Слов в словарях: <b>${words}</b>
⛔ Заблокировано: <b>${banned}</b>`);
}

async function cmdUsers(bot: TelegramBot, chatId: string, arg?: string) {
    // /users 20 — последние 20; /users ann — поиск по части username
    const search = arg && !/^\d+$/.test(arg) ? arg.replace(/^@/, '') : '';
    const take = search ? 30 : Math.min(Math.max(Number(arg) || 10, 1), 30);
    const users = await prisma.user.findMany({
        where: search ? { username: { contains: search, mode: 'insensitive' } } : {},
        orderBy: { createdAt: 'desc' },
        take
    });
    if (users.length === 0) return reply(bot, chatId, search ? `Никого с «${escapeHtml(search)}» в username.` : 'Пользователей пока нет.');

    const lines = users.map(u => {
        const marks = [
            premiumActive(u) ? `💎 до ${fmtDate(u.premiumUntil)}` : '',
            u.isBanned ? '⛔' : ''
        ].filter(Boolean).join(' ');
        return `• ${userLabel(u)} · ${u.level || '—'} · с ${fmtDate(u.createdAt)}${marks ? ` · ${marks}` : ''}`;
    });

    const title = search ? `Найдено: ${users.length}` : `Последние ${users.length}`;
    await reply(bot, chatId, `👥 <b>${title}</b>\n\n${lines.join('\n')}\n\nПодробнее: /user &lt;id&gt;`);
}

async function cmdUser(bot: TelegramBot, chatId: string, ref?: string) {
    const u = await findUser(ref);
    if (!u) return reply(bot, chatId, NOT_FOUND_HINT);

    const [words, learned, messages, lastPayment] = await Promise.all([
        prisma.vocabularyItem.count({ where: { userId: u.id } }),
        prisma.vocabularyItem.count({ where: { userId: u.id, repetition: { gte: 5 } } }),
        prisma.message.count({ where: { userId: u.id, role: 'user' } }),
        prisma.transaction.findFirst({ where: { userId: u.id, status: 'SUCCESS' }, orderBy: { createdAt: 'desc' } })
    ]);

    const premium = premiumActive(u)
        ? `✅ до <b>${fmtDate(u.premiumUntil)}</b>`
        : u.premiumUntil ? `❌ истёк ${fmtDate(u.premiumUntil)}` : '❌ нет';

    await reply(bot, chatId, `👤 <b>${userLabel(u)}</b>${u.isBanned ? '\n⛔ <b>Заблокирован</b>' : ''}

🎚 Уровень: <b>${u.level || '—'}</b> · голос ${escapeHtml(u.voice)} · стиль ${escapeHtml(u.speakingStyle)}
💎 Premium: ${premium}
💳 Последнее начисление: ${lastPayment ? `${lastPayment.provider === 'ADMIN' ? 'выдан вручную' : `оплата ${escapeHtml(lastPayment.provider)}`}, ${fmtDate(lastPayment.createdAt)}` : '—'}
🎙 Голосовых осталось сегодня: ${premiumActive(u) ? '∞' : u.audioTokens}

📅 Регистрация: ${fmtDate(u.createdAt)}
🕒 Последняя активность: ${fmtDateTime(u.lastActivityAt)}
🔥 Серия: ${u.streakCount} · сообщений: ${messages}
📚 Слов: ${words} (выучено ${learned})${u.learnerProfile ? `\n\n🧠 <b>Профиль ученика</b>\n<i>${escapeHtml(u.learnerProfile.slice(0, 700))}</i>` : ''}`);
}

async function cmdPremium(bot: TelegramBot, chatId: string, ref?: string, daysArg?: string) {
    const days = Number(daysArg);
    if (!ref || !Number.isInteger(days) || days < 1 || days > MAX_PREMIUM_DAYS) {
        return reply(bot, chatId, 'Формат: /premium &lt;id | @username&gt; &lt;дней&gt;\nНапример: /premium 123456789 30');
    }

    const { user: u, reason } = await findOrCreateFromTelegram(bot, ref);
    if (!u) return reply(bot, chatId, `❌ Пользователь не найден.\n\n${reason || ''}`);

    // Продлеваем от текущей даты окончания, если Premium ещё активен
    const base = premiumActive(u) ? u.premiumUntil! : new Date();
    const premiumUntil = new Date(base.getTime() + days * DAY_MS);

    await prisma.$transaction([
        prisma.user.update({ where: { id: u.id }, data: { isPremium: true, premiumUntil } }),
        // Запись для учёта: кто и когда выдал Premium вручную
        prisma.transaction.create({
            data: {
                userId: u.id,
                provider: 'ADMIN',
                amount: 0,
                currency: 'USD',
                status: 'SUCCESS',
                description: `Premium выдан вручную на ${days} дн. администратором ${chatId}`
            }
        })
    ]);
    console.log(`🛠 Admin ${chatId}: premium +${days}d for ${u.id} (until ${premiumUntil.toISOString()})`);

    let notified = '✉️ Пользователь уведомлён.';
    try {
        await bot.sendMessage(u.id, `🎁 <b>Тебе подарен Premium на ${days} дн.!</b>\n\nДействует до <b>${fmtDate(premiumUntil)}</b>: безлимитные голосовые, подробный разбор ошибок, все голоса и стили.\n\nПриятного обучения! 🚀`, { parse_mode: 'HTML' });
    } catch {
        notified = '⚠️ Уведомить не удалось (пользователь заблокировал бота?).';
    }

    await reply(bot, chatId, `✅ Premium для ${userLabel(u)} до <b>${fmtDate(premiumUntil)}</b> (+${days} дн.)\n${notified}`);
}

async function cmdRevoke(bot: TelegramBot, chatId: string, ref?: string) {
    const u = await findUser(ref);
    if (!u) return reply(bot, chatId, NOT_FOUND_HINT);

    await prisma.user.update({ where: { id: u.id }, data: { isPremium: false, premiumUntil: new Date() } });
    console.log(`🛠 Admin ${chatId}: premium revoked for ${u.id}`);
    await reply(bot, chatId, `✅ Premium снят у ${userLabel(u)}.`);
}

async function cmdBan(bot: TelegramBot, chatId: string, ref: string | undefined, banned: boolean) {
    const u = await findUser(ref);
    if (!u) return reply(bot, chatId, NOT_FOUND_HINT);
    if (banned && isAdmin(u.id)) return reply(bot, chatId, 'Нельзя заблокировать администратора.');

    await prisma.user.update({ where: { id: u.id }, data: { isBanned: banned } });
    console.log(`🛠 Admin ${chatId}: ${banned ? 'banned' : 'unbanned'} ${u.id}`);
    await reply(bot, chatId, banned
        ? `⛔ ${userLabel(u)} заблокирован: бот и мини-приложение не будут ему отвечать.`
        : `✅ ${userLabel(u)} разблокирован.`);
}

const BROADCAST_HELP = `📣 <b>Как сделать рассылку</b>

Первая строка — команда и параметры, со второй строки — текст (можно с жирным, курсивом и ссылками):

<code>/broadcast inactive 7 at 12:00 app
Привет! Мы добавили новые голоса 🎙 Заходи попрактиковаться!</code>

<b>Кому:</b> all — всем (по умолчанию) · free — без Premium · premium — с Premium · inactive 7 — не заходили 7+ дней
<b>Когда:</b> сразу (по умолчанию) · at 12:00 · at 10.12 12:00 · in 2h · in 30m (время — ваше местное)
<b>app</b> — добавить кнопку «📚 Открыть приложение»

Перед отправкой бот покажет предпросмотр и попросит подтвердить.`;

const STATUS_RU: Record<string, string> = {
    DRAFT: '📝 черновик', SCHEDULED: '⏰ запланирована', SENDING: '📤 отправляется',
    DONE: '✅ отправлена', CANCELLED: '❌ отменена'
};

async function adminTimezone(chatId: string): Promise<string> {
    const admin = await prisma.user.findUnique({ where: { id: chatId }, select: { timezone: true } });
    return admin?.timezone || 'UTC';
}

function fmtInTz(d: Date, tz: string): string {
    return d.toLocaleString('ru-RU', { timeZone: tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

async function cmdBroadcast(bot: TelegramBot, chatId: string, msg: TelegramBot.Message) {
    const full = msg.text || '';
    const newline = full.indexOf('\n');
    const body = newline === -1 ? '' : full.slice(newline + 1);
    if (!body.trim()) return reply(bot, chatId, BROADCAST_HELP);
    if (body.length > 4000) return reply(bot, chatId, '⚠️ Текст слишком длинный: максимум 4000 символов.');

    const firstLine = full.slice(0, newline).replace(/^\/broadcast(@\w+)?/i, '');
    const tz = await adminTimezone(chatId);
    const opts = parseBroadcastOptions(firstLine, tz);
    if (opts.error) return reply(bot, chatId, `⚠️ ${escapeHtml(opts.error)}\n\nПодробнее: /broadcast`);

    // Переносим форматирование текста (жирный, ссылки…) — смещения считаем от начала текста
    const bodyStart = newline + 1;
    const entities = (msg.entities || [])
        .filter(e => e.offset >= bodyStart && e.type !== 'bot_command')
        .map(e => ({ ...e, offset: e.offset - bodyStart }));

    const broadcast = await prisma.broadcast.create({
        data: {
            adminId: chatId,
            text: body,
            entities: entities.length ? (entities as any) : undefined,
            segment: opts.segment,
            withAppButton: opts.withAppButton,
            scheduledAt: opts.scheduledAt
        }
    });
    const recipients = await countRecipients(opts.segment);

    // Предпросмотр — ровно так, как увидят пользователи
    await reply(bot, chatId, '👀 <b>Предпросмотр:</b>');
    await sendBroadcastMessage(bot, chatId, broadcast);

    const isNow = opts.scheduledAt.getTime() - Date.now() < 60_000;
    await bot.sendMessage(chatId,
        `👥 Получатели: <b>${recipients}</b> (${describeSegment(opts.segment)})\n` +
        `🕒 Отправка: <b>${isNow ? 'сразу после подтверждения' : fmtInTz(opts.scheduledAt, tz) + ` (${escapeHtml(tz)})`}</b>`,
        {
            parse_mode: 'HTML',
            reply_markup: {
                inline_keyboard: [[
                    { text: isNow ? '✅ Отправить' : '✅ Запланировать', callback_data: `bc_confirm_${broadcast.id}` },
                    { text: '❌ Отмена', callback_data: `bc_cancel_${broadcast.id}` }
                ]]
            }
        });
}

async function cmdBroadcasts(bot: TelegramBot, chatId: string) {
    const tz = await adminTimezone(chatId);
    const list = await prisma.broadcast.findMany({
        where: { status: { not: 'DRAFT' } },
        orderBy: { createdAt: 'desc' },
        take: 5
    });
    if (list.length === 0) return reply(bot, chatId, 'Рассылок пока не было. Как сделать: /broadcast');

    const lines = list.map(b => {
        const preview = escapeHtml(b.text.replace(/\s+/g, ' ').slice(0, 50));
        const stats = b.status === 'DONE' || b.status === 'SENDING'
            ? ` · ✅ ${b.sent} ⛔ ${b.blocked}${b.failed ? ` ⚠️ ${b.failed}` : ''}${b.status === 'SENDING' ? ` из ${b.total}` : ''}`
            : '';
        return `${STATUS_RU[b.status] || b.status} · ${fmtInTz(b.scheduledAt, tz)} · ${describeSegment(b.segment)}${stats}\n<i>${preview}${b.text.length > 50 ? '…' : ''}</i>`;
    });

    const cancellable = list.filter(b => b.status === 'SCHEDULED' || b.status === 'SENDING');
    await bot.sendMessage(chatId, `📣 <b>Последние рассылки</b>\n\n${lines.join('\n\n')}`, {
        parse_mode: 'HTML',
        reply_markup: cancellable.length
            ? { inline_keyboard: cancellable.map(b => [{ text: `❌ Отменить: ${b.text.slice(0, 25)}`, callback_data: `bc_cancel_${b.id}` }]) }
            : undefined
    } as any);
}

/** Кнопки «Отправить / Отмена» под предпросмотром рассылки. */
export async function handleBroadcastCallback(bot: TelegramBot, query: TelegramBot.CallbackQuery, action: string, chatId: string, messageId: number) {
    if (!isAdmin(chatId)) return bot.answerCallbackQuery(query.id);

    const [, op, id] = action.match(/^bc_(confirm|cancel)_(.+)$/) || [];
    const b = id ? await prisma.broadcast.findUnique({ where: { id } }) : null;
    if (!b) return bot.answerCallbackQuery(query.id, { text: 'Рассылка не найдена' });

    if (op === 'confirm') {
        if (b.status !== 'DRAFT') return bot.answerCallbackQuery(query.id, { text: 'Уже подтверждена или отменена' });
        await prisma.broadcast.update({ where: { id: b.id }, data: { status: 'SCHEDULED' } });
        const tz = await adminTimezone(chatId);
        const isNow = b.scheduledAt.getTime() - Date.now() < 60_000;
        await bot.editMessageText(isNow
            ? '📤 Рассылка запущена — начнётся в течение минуты. Отчёт пришлю по завершении. Статус: /broadcasts'
            : `⏰ Рассылка запланирована на ${fmtInTz(b.scheduledAt, tz)}. Отменить можно в /broadcasts`,
            { chat_id: chatId, message_id: messageId });
        console.log(`🛠 Admin ${chatId}: broadcast ${b.id} confirmed (${b.segment}, at ${b.scheduledAt.toISOString()})`);
        return bot.answerCallbackQuery(query.id, { text: 'Готово' });
    }

    if (b.status === 'DONE' || b.status === 'CANCELLED') {
        return bot.answerCallbackQuery(query.id, { text: 'Эта рассылка уже завершена' });
    }
    await prisma.broadcast.update({ where: { id: b.id }, data: { status: 'CANCELLED', finishedAt: new Date() } });
    await bot.editMessageText(
        b.status === 'SENDING' ? `❌ Рассылка остановлена. Успели получить: ${b.sent}.` : '❌ Рассылка отменена.',
        { chat_id: chatId, message_id: messageId }).catch(() => {});
    console.log(`🛠 Admin ${chatId}: broadcast ${b.id} cancelled`);
    return bot.answerCallbackQuery(query.id, { text: 'Отменено' });
}

/** Возвращает true, если сообщение было админ-командой и обработано. */
export async function handleAdminCommand(bot: TelegramBot, msg: TelegramBot.Message): Promise<boolean> {
    const chatId = msg.chat.id.toString();
    const match = msg.text?.match(/^\/(stats|users|user|premium|revoke|ban|unban|admin|broadcasts|broadcast)(?:@\w+)?(?:\s+(.*))?$/s);
    if (!match) return false;
    if (!isAdmin(chatId)) return true; // для остальных — молча игнорируем

    const [, cmd, rest = ''] = match;
    const args = rest.trim().split(/\s+/).filter(Boolean);

    try {
        switch (cmd) {
            case 'stats': await cmdStats(bot, chatId); break;
            case 'users': await cmdUsers(bot, chatId, args[0]); break;
            case 'user': await cmdUser(bot, chatId, args[0]); break;
            case 'premium': await cmdPremium(bot, chatId, args[0], args[1]); break;
            case 'revoke': await cmdRevoke(bot, chatId, args[0]); break;
            case 'ban': await cmdBan(bot, chatId, args[0], true); break;
            case 'unban': await cmdBan(bot, chatId, args[0], false); break;
            case 'broadcast': await cmdBroadcast(bot, chatId, msg); break;
            case 'broadcasts': await cmdBroadcasts(bot, chatId); break;
            default: await reply(bot, chatId, ADMIN_HELP);
        }
    } catch (e: any) {
        console.error(`Admin command /${cmd} failed:`, e?.message || e);
        await reply(bot, chatId, `⚠️ Ошибка: ${escapeHtml(e?.message || String(e))}`).catch(() => {});
    }
    return true;
}
