const { logBroadcastEval } = require('../config.json');

module.exports = {
	async execute(client, processQueueEntry) {
		// console.log('nameSync');

		if (logBroadcastEval) {
			// eslint-disable-next-line no-console
			console.log('Broadcasting processQueueTasks/nameSync.js to shards...');
		}

		// Keep the task marked as running until all shards are done, so runs of the same guild can't pile up
		await client.shard.broadcastEval(async (c, { guildId, processQueueEntryId, setting }) => {
			try {
				const { DBProcessQueue, DBDiscordUsers } = require(`${__dirname.replace(/Elitebotix\\.+/gm, '')}Elitebotix\\dbObjects`);
				const { Op } = require('sequelize');

				let guild;
				try {
					guild = await c.guilds.cache.get(guildId);
				} catch (e) {
					if (e.message === 'Missing Access') {
						await DBProcessQueue.destroy({ where: { id: processQueueEntryId } });
						return;
					} else {
						return console.error('processQueueTasks/nameSync.js fetch guild', e);
					}
				}

				if (!guild || guild.shardId !== c.shardId) {
					return;
				}

				//Fetch all members
				let members = null;
				try {
					// A full fetch of a big server takes minutes and is rate limited by Discord: use the cache when it is (nearly) complete
					let fetchedMembers;
					if (guild.members.cache.size >= guild.memberCount * 0.9) {
						fetchedMembers = guild.members.cache;
					} else {
						fetchedMembers = await guild.members.fetch({ time: 120000 });
					}

					members = fetchedMembers.filter(member => member.user.bot !== true).map(member => member);
				} catch (e) {
					if (e.message !== 'Members didn\'t arrive in time.') {
						console.error('processQueueTasks/nameSync.js | Get members', e);
					}

					return;
				}

				let attributes = ['userId', 'osuName'];

				if (setting === 'osunameandrank') {
					attributes.push('osuRank');
				}

				// Query in chunks (huge IN lists are slow) and index by userId
				let discordUsersById = new Map();
				for (let i = 0; i < members.length; i += 2000) {
					const chunk = await DBDiscordUsers.findAll({
						attributes: attributes,
						where: {
							osuName: {
								[Op.ne]: null,
							},
							osuUserId: {
								[Op.ne]: null,
							},
							osuVerified: true,
							userId: {
								[Op.in]: members.slice(i, i + 2000).map(member => member.user.id),
							},
						},
						raw: true,
					});

					for (let j = 0; j < chunk.length; j++) {
						discordUsersById.set(chunk[j].userId, chunk[j]);
					}
				}

				for (let i = 0; i < members.length; i++) {
					//Get the user
					let discordUser = discordUsersById.get(members[i].user.id);

					if (discordUser && members[i].user.id !== guild.ownerId) {
						try {
							//Get the users displayname
							let userDisplayName = members[i].user.username;

							if (members[i].nickname) {
								userDisplayName = members[i].nickname;
							}

							//Set what the user's nickname should be
							let nickname = '';
							if (setting === 'osuname') {
								nickname = discordUser.osuName;
							} else if (setting === 'osunameandrank') {
								let rank = discordUser.osuRank;
								if (rank.length > 4) {
									rank = `${rank.substring(0, rank.length - 3)}k`;
								}

								nickname = `${discordUser.osuName} [${rank}]`;
							}
							//Set nickname if needed
							if (userDisplayName !== nickname) {
								await members[i].setNickname(nickname);
							}
						} catch (e) {
							if (e.message !== 'Missing Permissions') {
								return console.error('processQueueTasks/nameSync.js setNickname', e);
							}
						}
					}
				}
			} catch (e) {
				console.error('Error in processQueueTasks/nameSync.js', e);
			}
		}, { context: { guildId: processQueueEntry.guildId, processQueueEntryId: processQueueEntry.id, setting: processQueueEntry.additions } }).catch((error) => {
			console.error('processQueueTasks/nameSync.js broadcastEval', error.message);
		});

		//Set the date and prepare for new execution
		let date = new Date();
		date.setMinutes(date.getMinutes() + 10);
		processQueueEntry.date = date;
		processQueueEntry.beingExecuted = false;
		processQueueEntry.save();
	},
};