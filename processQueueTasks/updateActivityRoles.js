const { DBActivityRoles } = require('../dbObjects');
const { logBroadcastEval } = require('../config.json');

module.exports = {
	async execute(client, processQueueEntry) {
		// console.log('updateActivityRoles');

		const activityRoles = await DBActivityRoles.findAll({
			attributes: ['roleId', 'pointsCutoff', 'rankCutoff', 'percentageCutoff'],
			where: {
				guildId: processQueueEntry.guildId
			}
		});

		if (!activityRoles.length) {
			processQueueEntry.destroy();
			return;
		}

		if (logBroadcastEval) {
			// eslint-disable-next-line no-console
			console.log('Broadcasting processQueueTasks/updateActivtyRoles.js to shards...');
		}

		client.shard.broadcastEval(async (c, { guildId, activityRoles }) => {
			try {

				let guild;

				try {
					guild = await c.guilds.cache.get(guildId);
				} catch (e) {
					if (e.message === 'Missing Access') {
						return;
					} else {
						return console.error(e);
					}
				}

				if (!guild || guild.shardId !== c.shardId) {
					return;
				}

				let activityRoleObjects = [];

				for (let i = 0; i < activityRoles.length; i++) {
					const role = await guild.roles.cache.get(activityRoles[i].roleId);
					if (role) {
						activityRoleObjects.push(role);
					} else {
						activityRoles.splice(i, 1);
						i--;
					}
				}

				//Fetch all members
				let members = null;
				try {
					members = await guild.members.fetch({ time: 300000 });

					members = members.filter(member => member.user.bot !== true).map(member => member);
				} catch (e) {
					if (e.message !== 'Members didn\'t arrive in time.') {
						console.error('processQueueTasks/updateActivityRoles.js | Get members', e);
					}
					return;
				}

				// One query for the whole server instead of one per member
				const { DBServerUserActivity } = require(`${__dirname.replace(/Elitebotix\\.+/gm, '')}Elitebotix\\dbObjects`);

				const activityRows = await DBServerUserActivity.findAll({
					attributes: ['userId', 'points'],
					where: {
						guildId: guild.id
					},
					raw: true,
				});

				const activityByUserId = new Map();
				for (let i = 0; i < activityRows.length; i++) {
					if (!activityByUserId.has(activityRows[i].userId)) {
						activityByUserId.set(activityRows[i].userId, activityRows[i]);
					}
				}

				const membersById = new Map();
				let discordUsers = [];
				for (let i = 0; i < members.length; i++) {
					membersById.set(members[i].id, members[i]);

					const serverUserActivity = activityByUserId.get(members[i].id);

					if (serverUserActivity) {
						discordUsers.push(serverUserActivity);
					}
				}

				discordUsers.sort((a, b) => parseInt(b.points) - parseInt(a.points));

				let missingPermissionsMessage = false;

				for (let i = 0; i < discordUsers.length; i++) {
					let user = {
						id: discordUsers[i].userId,
						points: discordUsers[i].points,
						rank: i + 1,
						percentage: 100 / members.length * i,
					};

					let member = membersById.get(discordUsers[i].userId);

					for (let j = 0; j < activityRoles.length; j++) {
						let shouldHaveRole = true;

						if (activityRoles[j].pointsCutoff && activityRoles[j].pointsCutoff > user.points) {
							shouldHaveRole = false;
						}
						if (shouldHaveRole && activityRoles[j].rankCutoff && activityRoles[j].rankCutoff < user.rank) {
							shouldHaveRole = false;
						}
						if (shouldHaveRole && activityRoles[j].percentageCutoff && activityRoles[j].percentageCutoff < user.percentage) {
							shouldHaveRole = false;
						}

						if (shouldHaveRole) {
							try {
								if (!member.roles.cache.has(activityRoles[j].roleId)) {
									//Assign role if not there yet
									await member.roles.add(activityRoleObjects[j]);
								}
							} catch (e) {
								if (e.message === 'Missing Access' || e.message === 'Missing Permissions') {
									if (!missingPermissionsMessage) {
										const owner = await member.client.users.fetch(member.guild.ownerId);
										if (owner) {
											await owner.send(`I could not assign an activityrole to an user because I'm missing the \`Manage Roles\` permission on \`${member.guild.name}\` or because the role is higher than my highest role.`);
											missingPermissionsMessage = true;
										}
									}
									return;
								} else {
									return console.error(e);
								}
							}
						} else {
							try {
								if (member.roles.cache.has(activityRoles[j].roleId)) {
									//remove role if the role is there
									await member.roles.remove(activityRoleObjects[j]);
								}
							} catch (e) {
								if (e.message === 'Missing Access' || e.message === 'Missing Permissions') {
									if (!missingPermissionsMessage) {
										const owner = await member.client.users.fetch(member.guild.ownerId);
										if (owner) {
											await owner.send(`I could not remove an activityrole from an user because I'm missing the \`Manage Roles\` permission on \`${member.guild.name}\` or because the role is higher than my highest role.`);
											missingPermissionsMessage = true;
										}
									}
									return;
								} else {
									return console.error(e);
								}
							}
						}
					}
				}
			} catch (e) {
				console.error('Error in processQueueTasks/updateActivityRoles.js', e);
			}
		}, { context: { guildId: processQueueEntry.guildId, activityRoles: activityRoles } }).catch((error) => {
			console.error('processQueueTasks/updateActivityRoles.js broadcastEval', error.message);
		});

		processQueueEntry.destroy();
	},
};