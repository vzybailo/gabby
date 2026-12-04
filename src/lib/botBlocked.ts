import { prisma } from './prisma.js';

/** Если Telegram ответил «бот заблокирован» (403) — запоминаем, чтобы больше не писать этому пользователю. */
export async function markIfBotBlocked(error: any, userId: string): Promise<boolean> {
    const body = error?.response?.body;
    if (body?.error_code === 403 || /user is deactivated/i.test(body?.description || '')) {
        await prisma.user.update({ where: { id: userId }, data: { botBlockedAt: new Date() } }).catch(() => {});
        return true;
    }
    return false;
}
