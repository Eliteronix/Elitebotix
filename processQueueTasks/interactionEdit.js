const Discord = require('discord.js');

module.exports = {
	async execute(client, processQueueEntry) {
		// additions: <interaction token>;<content> (the content may contain ';' itself)
		const separatorIndex = processQueueEntry.additions.indexOf(';');
		const token = processQueueEntry.additions.substring(0, separatorIndex);
		const content = processQueueEntry.additions.substring(separatorIndex + 1);

		let interaction = new Discord.InteractionWebhook(client, client.application.id, token);

		try {
			// Replaces the text of the original response. Edits don't ping anybody, use interactionResponse for messages that have to ping.
			await interaction.editMessage('@original', content);
		} catch (error) {
			if (error.message === 'Invalid Webhook Token' || error.message === 'Unknown Webhook') {
				// Interaction token expired (15 minutes), nothing left to update
			} else {
				// Original response can't be edited, send it as a new message instead
				try {
					await interaction.send(content);
				} catch (e) {
					if (e.message !== 'Invalid Webhook Token') {
						console.error('processQueueTasks/interactionEdit.js', e);
					}
				}
			}
		}

		processQueueEntry.destroy();
	},
};
