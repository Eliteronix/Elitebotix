const { PermissionsBitField, SlashCommandBuilder } = require('discord.js');
const { showUnknownInteractionError } = require('../config.json');

module.exports = {
	name: 'ship',
	description: 'Lets you check how compatible two users are.',
	integration_types: [0, 1], // 0 for guild, 1 for user
	contexts: [0, 1, 2], // 0 for guilds, 1 for bot DMs, 2 for user DMs
	botPermissions: PermissionsBitField.Flags.SendMessages,
	botPermissionsTranslated: 'Send Messages',
	cooldown: 5,
	tags: 'misc',
	data: new SlashCommandBuilder()
		.setName('ship')
		.setNameLocalizations({
			'de': 'ship',
			'en-GB': 'ship',
			'en-US': 'ship',
		})
		.setDescription('Lets you check how compatible two users are.')
		.setDescriptionLocalizations({
			'de': 'Lässt dich überprüfen, wie kompatibel zwei Nutzer sind.',
			'en-GB': 'Lets you check how compatible two users are.',
			'en-US': 'Lets you check how compatible two users are.',
		})
		.setDMPermission(true)
		.addStringOption(option =>
			option.setName('user')
				.setNameLocalizations({
					'de': 'nutzer',
					'en-GB': 'user',
					'en-US': 'user',
				})
				.setDescription('The user or name to ship')
				.setDescriptionLocalizations({
					'de': 'Der Nutzer oder Name, zum shippen',
					'en-GB': 'The user or name to ship',
					'en-US': 'The user or name to ship',
				})
				.setRequired(true)
		)
		.addStringOption(option =>
			option.setName('user2')
				.setNameLocalizations({
					'de': 'nutzer2',
					'en-GB': 'user2',
					'en-US': 'user2',
				})
				.setDescription('The user or name to ship')
				.setDescriptionLocalizations({
					'de': 'Der Nutzer oder Name, zum shippen',
					'en-GB': 'The user or name to ship',
					'en-US': 'The user or name to ship',
				})
				.setRequired(false)
		),
	async execute(interaction) {
		try {
			await interaction.deferReply();
		} catch (error) {
			if (error.message === 'Unknown interaction' && showUnknownInteractionError || error.message !== 'Unknown interaction') {
				console.error(error);
			}
			const timestamps = interaction.client.cooldowns.get(this.name);
			timestamps.delete(interaction.user.id);
			return;
		}

		try {
			let firstName = await getName(interaction, `<@${interaction.user.id}>`);
			let secondName = await getName(interaction, interaction.options.getString('user'));

			if (interaction.options.getString('user2')) {
				firstName = await getName(interaction, interaction.options.getString('user'));
				secondName = await getName(interaction, interaction.options.getString('user2'));
			}

			const compatibility = Math.floor(Math.random() * 100) + 1;

			let data = [];
			data.push(`\`${firstName.replace(/`/g, '')}\` + \`${secondName.replace(/`/g, '')}\``);

			const shipname = `${firstName.substring(0, firstName.length / 2)}${secondName.substring(secondName.length / 2, secondName.length)}`;

			data.push(`Shipping name: \`${shipname.replace(/`/g, '')}\``);
			data.push(`Compatibility: ${compatibility}%`);

			await interaction.editReply(data.join('\n'));
		} catch (e) {
			if (e.message !== 'Error [GuildMembersTimeout]: Members didn\'t arrive in time.') {
				console.error('commands/ship.js | Get ship member', e);
			}

			await interaction.editReply('Error, please try again later.');
		}
	},
};

async function getName(interaction, argument) {
	let name = argument;

	const mention = argument.match(/<@!?(\d+)>/);

	// The argument can contain more than just the mention (pasted text), only the id inside the mention is an id
	if (mention) {
		const id = mention[1];
		let resolvedName = null;

		try {
			const user = await interaction.client.users.fetch(id);
			resolvedName = user.displayName || user.username;
		} catch (e) {
			// Unknown user, keep the text as it is
		}

		if (interaction.guild) {
			try {
				//Get bot member
				const members = await interaction.guild.members.fetch({ user: [id], time: 300000 });
				const member = members.first();

				if (member && member.displayName) {
					resolvedName = member.displayName;
				}
			} catch (e) {
				if (!resolvedName) {
					throw e;
				}
			}
		}

		if (resolvedName) {
			name = argument.replace(mention[0], resolvedName);
		}
	}

	return name;
}
