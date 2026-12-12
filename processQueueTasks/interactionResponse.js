const Discord = require('discord.js');

module.exports = {
	async execute(client, processQueueEntry) {
		// additions: <interaction token>;<content> (the content may contain ';' itself)
		const separatorIndex = processQueueEntry.additions.indexOf(';');
		const token = processQueueEntry.additions.substring(0, separatorIndex);
		const content = processQueueEntry.additions.substring(separatorIndex + 1);

		let interaction = new Discord.InteractionWebhook(client, client.application.id, token);

		// Sends a new message (use the interactionEdit task to edit the original response instead)
		await interaction.send(content);

		processQueueEntry.destroy();
	},
};
