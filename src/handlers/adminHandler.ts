// Админ-команды в боте. Работают только для id из ADMIN_ID (можно несколько через запятую),
// для остальных пользователей бот на них просто не реагирует.
import TelegramBot from 'node-telegram-bot-api';
import { prisma } from '../lib/prisma.js';
import { escapeHtml } from '../utils/textUtils.js';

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
/unban &lt;id | @username&gt; — разблокировать`;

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
 */
async function findOrCreateFromTelegram(bot: TelegramBot, ref: string | undefined) {
    const existing = await findUser(ref);
    if (existing || !ref || !/^\d+$/.test(ref.trim())) return existing;

    try {
        const chat = await bot.getChat(ref.trim());
        if (chat.type !== 'private') return null;
        return await prisma.user.create({ data: { id: String(chat.id), username: chat.username || null } });
    } catch {
        return null; // такого чата нет или пользователь не запускал бота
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

    const u = await findOrCreateFromTelegram(bot, ref);
    if (!u) return reply(bot, chatId, NOT_FOUND_HINT);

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

/** Возвращает true, если сообщение было админ-командой и обработано. */
export async function handleAdminCommand(bot: TelegramBot, msg: TelegramBot.Message): Promise<boolean> {
    const chatId = msg.chat.id.toString();
    const match = msg.text?.match(/^\/(stats|users|user|premium|revoke|ban|unban|admin)(?:@\w+)?(?:\s+(.*))?$/s);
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
            default: await reply(bot, chatId, ADMIN_HELP);
        }
    } catch (e: any) {
        console.error(`Admin command /${cmd} failed:`, e?.message || e);
        await reply(bot, chatId, `⚠️ Ошибка: ${escapeHtml(e?.message || String(e))}`).catch(() => {});
    }
    return true;
}
