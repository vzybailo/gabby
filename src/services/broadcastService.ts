// Рассылки администратора: выбор получателей, разбор времени отправки и сама отправка.
import TelegramBot from 'node-telegram-bot-api';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { miniAppButton } from '../lib/onboarding.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SEND_DELAY_MS = 50;      // ~20 сообщений в секунду — с запасом до лимита Telegram (30/с)
const BATCH_SIZE = 100;

// ---------- Получатели ----------

export function describeSegment(segment: string): string {
    if (segment === 'free') return 'без Premium';
    if (segment === 'premium') return 'с Premium';
    if (segment.startsWith('inactive:')) return `не заходили ${segment.split(':')[1]}+ дн.`;
    return 'все';
}

/** Условие выборки получателей: никогда не пишем заблокированным админом и тем, кто заблокировал бота. */
export function segmentWhere(segment: string, now = new Date()): Prisma.UserWhereInput {
    const base: Prisma.UserWhereInput = { isBanned: false, botBlockedAt: null };
    const premiumNow: Prisma.UserWhereInput = { isPremium: true, premiumUntil: { gt: now } };

    if (segment === 'premium') return { ...base, ...premiumNow };
    if (segment === 'free') return { ...base, NOT: premiumNow };
    if (segment.startsWith('inactive:')) {
        const days = Number(segment.split(':')[1]) || 7;
        return { ...base, lastActivityAt: { lt: new Date(now.getTime() - days * DAY_MS) } };
    }
    return base;
}

export async function countRecipients(segment: string): Promise<number> {
    return prisma.user.count({ where: segmentWhere(segment) });
}

// ---------- Разбор параметров первой строки ----------

/** Перевод «местного» времени в часовом поясе tz в настоящий момент UTC. */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
    const guess = new Date(Date.UTC(y, mo - 1, d, h, mi));
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).formatToParts(guess);
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const asLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    return new Date(guess.getTime() - (asLocal - guess.getTime()));
}

export type BroadcastOptions = { segment: string; scheduledAt: Date; withAppButton: boolean; error?: string };

/**
 * Параметры в первой строке после /broadcast, в любом порядке:
 *   at 10.12 12:00 | at 12:00 | in 2h | in 30m   — когда отправить (по умолчанию сразу)
 *   all | free | premium | inactive 7            — кому (по умолчанию всем)
 *   app                                          — добавить кнопку «Открыть приложение»
 */
export function parseBroadcastOptions(line: string, timezone: string, now = new Date()): BroadcastOptions {
    const tokens = line.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const opts: BroadcastOptions = { segment: 'all', scheduledAt: now, withAppButton: false };
    const tz = timezone || 'UTC';

    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t === 'all' || t === 'free' || t === 'premium') opts.segment = t;
        else if (t === 'app') opts.withAppButton = true;
        else if (t === 'inactive') {
            const days = Number(tokens[i + 1]);
            if (!Number.isInteger(days) || days < 1) return { ...opts, error: 'После inactive укажите число дней, например: inactive 7' };
            opts.segment = `inactive:${days}`;
            i++;
        } else if (t === 'in') {
            const m = tokens[i + 1]?.match(/^(\d+)(m|h|d)$/);
            if (!m) return { ...opts, error: 'Формат: in 30m, in 2h или in 1d' };
            const mult = m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : DAY_MS;
            opts.scheduledAt = new Date(now.getTime() + Number(m[1]) * mult);
            i++;
        } else if (t === 'at') {
            // at 12:00 или at 10.12 12:00 (время — в вашем часовом поясе)
            let datePart: string | undefined;
            let timePart = tokens[i + 1];
            if (timePart && /^\d{1,2}\.\d{1,2}(\.\d{2,4})?$/.test(timePart)) {
                datePart = timePart;
                timePart = tokens[i + 2];
                i++;
            }
            const tm = timePart?.match(/^(\d{1,2}):(\d{2})$/);
            if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) return { ...opts, error: 'Формат: at 12:00 или at 10.12 12:00' };
            i++;

            const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now).split('-').map(Number);
            let [y, mo, d] = today as [number, number, number];
            if (datePart) {
                const [dd, mm, yy] = datePart.split('.').map(Number);
                if (!dd || !mm || mm > 12 || dd > 31) return { ...opts, error: 'Неверная дата. Формат: at 10.12 12:00' };
                d = dd; mo = mm;
                if (yy) y = yy < 100 ? 2000 + yy : yy;
            }
            let when = zonedToUtc(y, mo, d, Number(tm[1]), Number(tm[2]), tz);
            // «at 12:00» без даты, а 12:00 уже прошло — значит, завтра
            if (!datePart && when <= now) when = new Date(when.getTime() + DAY_MS);
            if (when <= now) return { ...opts, error: 'Это время уже прошло.' };
            opts.scheduledAt = when;
        } else {
            return { ...opts, error: `Непонятный параметр «${t}».` };
        }
    }
    return opts;
}

// ---------- Отправка ----------

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function messageOptions(b: { entities: unknown; withAppButton: boolean }): TelegramBot.SendMessageOptions {
    const opts: any = { disable_web_page_preview: true };
    if (Array.isArray(b.entities) && b.entities.length) opts.entities = JSON.stringify(b.entities);
    if (b.withAppButton) opts.reply_markup = { inline_keyboard: [[miniAppButton('📚 Открыть приложение')]] };
    return opts;
}

/** Отправляет рассылку (или предпросмотр) одному получателю. */
export async function sendBroadcastMessage(bot: TelegramBot, chatId: string, b: { text: string; entities: unknown; withAppButton: boolean }) {
    return bot.sendMessage(chatId, b.text, messageOptions(b));
}

let running = false;

/** Берёт запланированные рассылки, у которых подошло время, и отправляет их. Вызывается кроном раз в минуту. */
export async function processDueBroadcasts(bot: TelegramBot) {
    if (running) return;
    running = true;
    try {
        // Сначала продолжаем прерванные перезапуском, затем новые
        const due = await prisma.broadcast.findMany({
            where: { OR: [{ status: 'SENDING' }, { status: 'SCHEDULED', scheduledAt: { lte: new Date() } }] },
            orderBy: { scheduledAt: 'asc' }
        });
        for (const b of due) await runBroadcast(bot, b.id);
    } catch (e) {
        console.error('❌ Broadcast processing error:', e);
    } finally {
        running = false;
    }
}

async function runBroadcast(bot: TelegramBot, id: string) {
    let b = await prisma.broadcast.findUnique({ where: { id } });
    if (!b || (b.status !== 'SCHEDULED' && b.status !== 'SENDING')) return;

    if (b.status === 'SCHEDULED') {
        const total = await countRecipients(b.segment);
        b = await prisma.broadcast.update({ where: { id }, data: { status: 'SENDING', total } });
        console.log(`📣 Broadcast ${id}: sending to ${total} users (${b.segment})`);
    }

    const where = segmentWhere(b.segment);
    let cursor = b.cursor;
    let { sent, blocked, failed } = b;

    while (true) {
        // Проверяем, не отменили ли рассылку во время отправки
        const fresh = await prisma.broadcast.findUnique({ where: { id }, select: { status: true } });
        if (fresh?.status !== 'SENDING') return;

        const users = await prisma.user.findMany({
            where: { ...where, ...(cursor ? { id: { gt: cursor } } : {}) },
            orderBy: { id: 'asc' },
            take: BATCH_SIZE,
            select: { id: true }
        });
        if (users.length === 0) break;

        for (const u of users) {
            const result = await deliver(bot, u.id, b);
            if (result === 'sent') sent++;
            else if (result === 'blocked') blocked++;
            else failed++;
            cursor = u.id;
            await sleep(SEND_DELAY_MS);
        }
        await prisma.broadcast.update({ where: { id }, data: { cursor, sent, blocked, failed } });
    }

    await prisma.broadcast.update({ where: { id }, data: { status: 'DONE', finishedAt: new Date(), sent, blocked, failed } });
    console.log(`📣 Broadcast ${id} done: sent ${sent}, blocked ${blocked}, failed ${failed}`);

    await bot.sendMessage(b.adminId,
        `📣 <b>Рассылка завершена</b>\n\n✅ Доставлено: <b>${sent}</b>\n⛔ Заблокировали бота: <b>${blocked}</b>${failed ? `\n⚠️ Ошибки: <b>${failed}</b>` : ''}`,
        { parse_mode: 'HTML' }).catch(() => {});
}

async function deliver(bot: TelegramBot, userId: string, b: { text: string; entities: unknown; withAppButton: boolean }): Promise<'sent' | 'blocked' | 'failed'> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await sendBroadcastMessage(bot, userId, b);
            return 'sent';
        } catch (e: any) {
            const body = e?.response?.body;
            const code = body?.error_code;
            if (code === 429) {
                await sleep(((body?.parameters?.retry_after || 3) + 1) * 1000);
                continue;
            }
            if (code === 403 || /chat not found|user is deactivated/i.test(body?.description || '')) {
                // Пользователь заблокировал бота или удалил аккаунт — больше ему не пишем
                await prisma.user.update({ where: { id: userId }, data: { botBlockedAt: new Date() } }).catch(() => {});
                return 'blocked';
            }
            console.error(`Broadcast send to ${userId} failed:`, body?.description || e?.message);
            return 'failed';
        }
    }
    return 'failed';
}
