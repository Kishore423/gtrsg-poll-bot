const { parseUpdate } = require('./telegramUpdates');
const { NOT_AVAILABLE_OPTION } = require('./pollBuilder');

function managedGroupRoute(botKey, { botRef = null } = {}) {
  return {
    service: ['WHCL', 'PSA'].includes(botKey) ? botKey : null,
    bot_id: botRef || botKey || 'PRIMARY',
    bot_ref: botRef,
  };
}

// Applies one Telegram update to the data store. Shared by the production
// webhook route (server.js) and the local long-polling dev harness
// (scripts/dev-telegram.js) so both behave identically.
async function processTelegramUpdate(db, service, update, { botRef = null } = {}) {
  const event = parseUpdate(update);
  const botId = botRef || service;
  if (event.type === 'poll_vote' && db.getScheduledPollByTelegramId &&
      await db.getScheduledPollByTelegramId(event.pollId)) {
    const accepted = await db.applyScheduledPollResponse({
      updateId: update.update_id,
      pollId: event.pollId,
      userId: event.user.id,
      username: event.user.username,
      firstName: event.user.firstName,
      lastName: event.user.lastName,
      displayName: event.user.name,
      optionIds: event.optionIds,
      rawPayload: update,
      botId,
    });
    return { handled: accepted ? 'poll_vote' : 'duplicate' };
  }
  const handle = (repo) => applyGenericUpdate(repo, service, event, botRef);
  if (update.update_id === undefined || !db.beginWebhookEvent) return handle(db);

  return db.withWebhookTransaction(update.update_id, botId, async (tx) => {
    const accepted = await tx.beginWebhookEvent(update.update_id, botId, event.type);
    if (!accepted) return { handled: 'duplicate' };
    const result = await handle(tx);
    await tx.finishWebhookEvent(update.update_id, botId, result.handled === 'ignore' ? 'ignored' : 'processed');
    return result;
  });
}

async function applyGenericUpdate(db, service, event, botRef) {
  if (event.type === 'group_membership') {
    const route = managedGroupRoute(service, { botRef });
    if (['WHCL', 'PSA'].includes(service)) {
      await db.setTarget(service, { chat_id: event.chatId, title: event.title, active: event.active });
    }
    if (event.active && db.upsertTelegramGroupFromWebhook) {
      await db.upsertTelegramGroupFromWebhook({
        telegram_chat_id: event.chatId,
        group_name: event.title || `${service} group`,
        service: route.service,
        bot_id: route.bot_id,
        bot_ref: route.bot_ref,
      });
    }
    if (!event.active && db.setTelegramGroupEnabledByChatAndBot) {
      await db.setTelegramGroupEnabledByChatAndBot(
        event.chatId,
        route.bot_ref || route.bot_id,
        false,
      );
    }
    return {
      handled: 'group_membership',
      summary: `${service} bot ${event.active ? 'linked to' : 'removed from'} group ${event.title || event.chatId}`,
    };
  }

  if (event.type === 'group_seen') {
    if (['WHCL', 'PSA'].includes(service)) {
      await db.setTarget(service, { chat_id: event.chatId, title: event.title, active: true });
    }
    if (db.upsertTelegramGroupFromWebhook) {
      const route = managedGroupRoute(service, { botRef });
      await db.upsertTelegramGroupFromWebhook({
        telegram_chat_id: event.chatId,
        group_name: event.title || `${service} group`,
        service: route.service,
        bot_id: route.bot_id,
        bot_ref: route.bot_ref,
      });
    }
    return {
      handled: 'group_seen',
      summary: `${service} bot saw group ${event.title || event.chatId}`,
    };
  }

  if (event.type === 'poll_vote') {
    const poll = await db.getPollByProviderPollId(event.pollId);
    if (!poll) return { handled: 'ignore' };
    const optionNames = event.optionIds
      .map((i) => poll.options[i])
      .filter((name) => name && name !== NOT_AVAILABLE_OPTION);
    await db.upsertVoterVote(poll.id, {
      voter_id: event.user.id,
      option_names: optionNames,
      voted_at_ms: Date.now(),
      display_name: event.user.name,
    });
    return {
      handled: 'poll_vote',
      summary: `Vote: poll ${poll.id} ${event.user.name} -> ${optionNames.join(', ') || '(none)'}`,
    };
  }

  return { handled: 'ignore' };
}

module.exports = { processTelegramUpdate };
