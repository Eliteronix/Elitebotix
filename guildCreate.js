const Discord = require('discord.js');

module.exports = async function (guild) {
	let message = `Thanks for adding me to the server!\nUse </help:${guild.client.slashCommandData.find(command => command.name === 'help').id}> to get a list of commands!\nTo provide feedback please use </feedback:${guild.client.slashCommandData.find(command => command.name === 'feedback').id}>`;

	try {
		const systemChannel = await guild.channels.cache.get(guild.systemChannelId);
		if (systemChannel && systemChannel.permissionsFor(guild.members.cache.find(member => member.id === guild.client.user.id)).has(Discord.PermissionsBitField.Flags.SendMessages)) {
			await systemChannel.send(message);
		} else {
			const generalChannel = await guild.channels.cache.find(channel => channel.name === 'general' && channel.permissionsFor(guild.members.cache.find(member => member.id === guild.client.user.id)).has(Discord.PermissionsBitField.Flags.SendMessages));
			if (generalChannel) {
				await generalChannel.send(message);
			} else {
				const otherChannel = guild.channels.cache.find(channel => channel.type === Discord.ChannelType.GuildText && channel.permissionsFor(guild.members.cache.find(member => member.id === guild.client.user.id)).has(Discord.PermissionsBitField.Flags.SendMessages));
				if (otherChannel) {
					await otherChannel.send(message);
				}
			}
		}
	} catch (error) {
		// The welcome message is optional, the bot may not be allowed to see or write in the channel it picked (Missing Access / Missing Permissions)
		if (error.code !== 50001 && error.code !== 50013) {
			console.error('guildCreate.js | added message ' + error);
		}
	}
};
