import cron from 'node-cron';
import TelegramBot from 'node-telegram-bot-api';
import { processDueBroadcasts } from '../services/broadcastService.js';

/** Раз в минуту отправляет рассылки, у которых подошло время, и продолжает прерванные перезапуском. */
export function initBroadcastSender(bot: TelegramBot) {
    cron.schedule('* * * * *', () => {
        processDueBroadcasts(bot).catch(e => console.error('❌ Broadcast cron error:', e));
    });
    console.log('✅ Broadcast sender initialized');
}
