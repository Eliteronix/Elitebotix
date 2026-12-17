const { DBDiscordUsers, DBOsuMultiGames, DBOsuMultiGameScores, DBOsuMultiMatches, DBOsuBeatmaps } = require('../dbObjects');
const osu = require('node-osu');
const { PermissionsBitField, SlashCommandBuilder } = require('discord.js');
const { showUnknownInteractionError, matchMakingAcronyms } = require('../config.json');
const { Op } = require('sequelize');
const { getOsuPlayerName, multiToBanchoScore, getUserDuelStarRating, getOsuBeatmap, getOsuDuelLeague, getAvatar, logOsuAPICalls } = require('../utils');
const Canvas = require('@napi-rs/canvas');
const Discord = require('discord.js');
const fs = require('fs');
const Sequelize = require('sequelize');

module.exports = {
	name: 'osu-wrapped',
	description: 'Sums up the year in osu! for a user',
	integration_types: [0, 1], // 0 for guild, 1 for user
	contexts: [0, 1, 2], // 0 for guilds, 1 for bot DMs, 2 for user DMs
	botPermissions: [PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.AttachFiles],
	botPermissionsTranslated: 'Send Messages and Attach Files',
	cooldown: 15,
	tags: 'osu',
	data: new SlashCommandBuilder()
		.setName('osu-wrapped')
		.setNameLocalizations({
			'de': 'osu-wrapped',
			'en-GB': 'osu-wrapped',
			'en-US': 'osu-wrapped',
		})
		.setDescription('Sums up the year in osu! for a user')
		.setDescriptionLocalizations({
			'de': 'Summiert das Jahr in osu! für einen Benutzer',
			'en-GB': 'Sums up the year in osu! for a user',
			'en-US': 'Sums up the year in osu! for a user',
		})
		.setDMPermission(true)
		.addStringOption(option =>
			option.setName('username')
				.setNameLocalizations({
					'de': 'nutzername',
					'en-GB': 'username',
					'en-US': 'username',
				})
				.setDescription('The username, id or link of the player')
				.setDescriptionLocalizations({
					'de': 'Der Nutzername, die ID oder der Link des Spielers',
					'en-GB': 'The username, id or link of the player',
					'en-US': 'The username, id or link of the player',
				})
				.setRequired(false)
		)
		.addIntegerOption(option => {
			option.setName('year')
				.setNameLocalizations({
					'de': 'jahr',
					'en-GB': 'year',
					'en-US': 'year',
				})
				.setDescription('The year to get the wrapped for')
				.setDescriptionLocalizations({
					'de': 'Das Jahr, für das das Wrapped abgerufen werden soll',
					'en-GB': 'The year to get the wrapped for',
					'en-US': 'The year to get the wrapped for',
				})
				.setRequired(false);

			let wrappedYears = [];

			let wrappedYearDate = new Date();
			wrappedYearDate.setMonth(wrappedYearDate.getMonth() - 11); // Wrapped is usually released in early December, so we consider December as part of the previous year

			for (let i = 2018; i <= wrappedYearDate.getFullYear(); i++) {
				wrappedYears.push({
					name: i.toString(),
					value: i,
				});
			}

			wrappedYears.reverse();

			for (const wrappedYear of wrappedYears) {
				option.addChoices({ name: wrappedYear.name, value: wrappedYear.value });
			}

			return option;
		}
		),
	async execute(interaction) {
		//TODO: Check for use of acronym instead of match name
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

		let username = interaction.options.getString('username');

		let discordUser = null;

		if (username === null) {
			discordUser = await DBDiscordUsers.findOne({
				attributes: ['osuUserId', 'osuName'],
				where: {
					userId: interaction.user.id,
				}
			});

			if (discordUser === null) {
				username = interaction.user.username;

				if (interaction.member && interaction.member.nickname) {
					username = interaction.member.nickname;
				}
			}
		}

		//Get the user from the database if possible
		if (discordUser === null) {
			discordUser = await DBDiscordUsers.findOne({
				attributes: ['osuUserId', 'osuName'],
				where: {
					[Op.or]: {
						osuUserId: username,
						osuName: username,
						userId: username.replace('<@', '').replace('>', '').replace('!', ''),
					}
				}
			});
		}

		let osuUser = {
			osuUserId: null,
			osuName: null
		};

		if (discordUser) {
			osuUser.osuUserId = discordUser.osuUserId;
			osuUser.osuName = discordUser.osuName;
		}

		//Get the user from the API if needed
		if (!osuUser.osuUserId) {
			if (!username) {
				return await interaction.editReply('Could not find an osu! account for you. Please provide a username or connect your account with `/osu-link connect`.');
			}

			const osuApi = new osu.Api(process.env.OSUTOKENV1, {
				// baseUrl: sets the base api url (default: https://osu.ppy.sh/api)
				notFoundAsError: true, // Throw an error on not found instead of returning nothing. (default: true)
				completeScores: false, // When fetching scores also fetch the beatmap they are for (Allows getting accuracy) (default: false)
				parseNumeric: false // Parse numeric values into numbers/floats, excluding ids
			});

			try {
				logOsuAPICalls('commands/osu-wrapped.js');
				const user = await osuApi.getUser({ u: username });
				osuUser.osuUserId = user.id;
				osuUser.osuName = user.name;
			} catch (error) {
				return await interaction.editReply(`Could not find user \`${String(username).replace(/`/g, '')}\`.`);
			}
		}

		// Gather all the data
		let wrappedYearDate = new Date();
		wrappedYearDate.setMonth(wrappedYearDate.getMonth() - 11); // Wrapped is usually released in early December

		let year = wrappedYearDate.getFullYear();

		if (interaction.options.getInteger('year')) {
			year = interaction.options.getInteger('year');
		}

		let multiMatchesPlayed = await DBOsuMultiGameScores.findAll({
			attributes: ['matchId'],
			where: {
				osuUserId: osuUser.osuUserId,
				gameEndDate: {
					[Op.and]: {
						[Op.gte]: new Date(`${year}-01-01`),
						[Op.lte]: new Date(`${year}-12-31 23:59:59.999 UTC`),
					}
				},
				tourneyMatch: true,
				score: {
					[Op.gt]: 10000,
				},
				warmup: {
					[Op.not]: true,
				},
			},
		});

		if (multiMatchesPlayed.length === 0) {
			return await interaction.editReply(`\`${osuUser.osuName}\` didn't play any tournament matches in ${year}.`);
		}

		let multiScores = await DBOsuMultiGameScores.findAll({
			attributes: [
				'id',
				'score',
				'gameRawMods',
				'rawMods',
				'pp',
				'beatmapId',
				[Sequelize.fn('min', Sequelize.col('createdat')), 'createdAt'],
				'osuUserId',
				'count50',
				'count100',
				'count300',
				'countGeki',
				'countKatu',
				'countMiss',
				'maxCombo',
				'perfect',
				'mode',
				'matchId',
				'gameId',
				'team',
			],
			where: {
				matchId: {
					[Op.in]: multiMatchesPlayed.map(match => match.matchId),
				},
				score: {
					[Op.gt]: 10000,
				},
				warmup: {
					[Op.not]: true,
				},
			},
			group: [
				'id',
				'score',
				'gameRawMods',
				'rawMods',
				'pp',
				'beatmapId',
				'osuUserId',
				'count50',
				'count100',
				'count300',
				'countGeki',
				'countKatu',
				'countMiss',
				'maxCombo',
				'perfect',
				'mode',
				'matchId',
				'gameId',
				'team',
			],
			order: [
				['matchId', 'DESC'],
			],
		});

		// Get games
		let gameIds = [...new Set(multiScores.map(score => score.gameId))];

		let multiGames = await DBOsuMultiGames.findAll({
			attributes: ['gameId', 'warmup', 'gameStartDate', 'teamType'],
			where: {
				gameId: {
					[Op.in]: gameIds,
				},
				warmup: {
					[Op.not]: true,
				},
			},
			order: [
				['gameId', 'DESC'],
			],
		});

		// Add the game data to the scores
		for (let i = 0; i < multiScores.length; i++) {
			let game = multiGames.find(game => game.gameId === multiScores[i].gameId);

			if (!game) {
				multiScores.splice(i, 1);
				i--;
				continue;
			}

			multiScores[i].gameStartDate = game.gameStartDate;
			multiScores[i].teamType = game.teamType;
		}

		// Get the match data
		let matchIds = [...new Set(multiScores.map(score => score.matchId))];

		let multiMatches = await DBOsuMultiMatches.findAll({
			attributes: [
				'matchId',
				'matchName',
				'matchStartDate',
			],
			where: {
				matchId: {
					[Op.in]: matchIds,
				},
				matchName: {
					[Op.notLike]: '%scrim%',
				},
			},
		});

		// Add the match data to the scores
		for (let i = 0; i < multiScores.length; i++) {
			let match = multiMatches.find(match => match.matchId === multiScores[i].matchId);

			if (!match) {
				multiScores.splice(i, 1);
				i--;
				continue;
			}

			multiScores[i].matchName = match.matchName;
			multiScores[i].matchStartDate = match.matchStartDate;
		}

		if (multiScores.length === 0) {
			console.error('osu-wrapped: No scores found for user', osuUser.osuUserId, 'in year', year);
			return await interaction.editReply(`\`${osuUser.osuName}\` didn't play any tournament matches in ${year}.`);
		}

		let matchesChecked = [];
		let matchesWon = 0;
		let matchesLost = 0;

		let gamesChecked = [];
		let gamesWon = 0;
		let gamesLost = 0;

		let tourneyPPPlays = [];
		let mostPlayedWith = [];
		let tourneysPlayed = [];

		let lastUpdate = new Date();

		let matchScores = multiScores.filter(score => score.matchId === multiScores[0].matchId);
		let gameScores = null;
		let matchId = multiScores[0].matchId;
		let gameId = multiScores[0].gameId;

		for (let i = 0; i < multiScores.length; i++) {
			// if (multiScores[i].matchName.toLowerCase().includes('scrim')) { // TODO: Test if the sequelize query is enough
			// 	continue;
			// }

			if (new Date() - lastUpdate > 15000) {
				try {
					await interaction.editReply(`Processing ${i}/${multiScores.length} scores...`);
				} catch (error) {
					if (error.message !== 'Invalid Webhook Token') {
						throw error;
					}
				}
				lastUpdate = new Date();
			}

			if (matchId !== multiScores[i].matchId) {
				matchId = multiScores[i].matchId;
				matchScores = multiScores.filter(score => score.matchId === multiScores[i].matchId);
			}

			if (gameId !== multiScores[i].gameId) {
				gameId = multiScores[i].gameId;
				gameScores = null;
			}

			if (!matchesChecked.includes(multiScores[i].matchId)) {
				matchesChecked.push(multiScores[i].matchId);

				// Get all the scores for this game
				if (!gameScores) {
					gameScores = multiScores.filter(score => score.gameId === multiScores[i].gameId);
				}

				let ownScore = gameScores.find(score => score.osuUserId.toString() === osuUser.osuUserId);

				if (gameScores.length === 2 && gameScores[0].teamType === 0 && ownScore) {
					let otherScore = gameScores.find(score => score.osuUserId.toString() !== osuUser.osuUserId);

					if (parseInt(ownScore.score) > parseInt(otherScore.score)) {
						matchesWon++;
					} else {
						matchesLost++;
					}
				} else if (gameScores[0].teamType === 2) {
					let ownScores = gameScores.filter(score => score.osuUserId.toString() === String(osuUser.osuUserId));

					if (!ownScores.length) {
						ownScores = matchScores.filter(score => score.osuUserId.toString() === String(osuUser.osuUserId));
					}

					if (!ownScores.length) {
						continue;
					}

					let team = ownScores[0].team;

					let ownTeamScore = 0;
					let otherTeamScore = 0;

					for (let j = 0; j < gameScores.length; j++) {
						if (gameScores[j].team === team) {
							ownTeamScore += parseInt(gameScores[j].score);
						} else {
							otherTeamScore += parseInt(gameScores[j].score);
						}
					}

					if (ownTeamScore > otherTeamScore) {
						matchesWon++;
					} else {
						matchesLost++;
					}
				}
			}

			if (!gamesChecked.includes(multiScores[i].gameId)) {
				gamesChecked.push(multiScores[i].gameId);

				// Get all the scores for this game
				if (!gameScores) {
					gameScores = multiScores.filter(score => score.gameId === multiScores[i].gameId);
				}

				let ownScore = gameScores.find(score => score.osuUserId.toString() === osuUser.osuUserId);

				if (ownScore) {
					if (gameScores.length === 2 && gameScores[0].teamType === 0) {
						let otherScore = gameScores.find(score => score.osuUserId.toString() !== osuUser.osuUserId);

						if (parseInt(ownScore.score) > parseInt(otherScore.score)) {
							gamesWon++;
						} else {
							gamesLost++;
						}
					} else if (gameScores[0].teamType === 2) {
						let team = ownScore.team;

						let ownTeamScore = 0;
						let otherTeamScore = 0;

						for (let j = 0; j < gameScores.length; j++) {
							if (gameScores[j].team === team) {
								ownTeamScore += parseInt(gameScores[j].score);
							} else {
								otherTeamScore += parseInt(gameScores[j].score);
							}
						}

						if (ownTeamScore > otherTeamScore) {
							gamesWon++;
						} else {
							gamesLost++;
						}
					}
				}
			}

			if (multiScores[i].osuUserId.toString() !== osuUser.osuUserId) {
				let mostPlayedWithPlayer = mostPlayedWith.find(player => player.osuUserId === multiScores[i].osuUserId);

				if (mostPlayedWithPlayer) {
					// Check if this match has already been counted
					if (!mostPlayedWithPlayer.matches.includes(multiScores[i].matchId)) {
						mostPlayedWithPlayer.amount++;
						mostPlayedWithPlayer.matches.push(multiScores[i].matchId);
					}
				} else {
					mostPlayedWith.push({
						osuName: await getOsuPlayerName(multiScores[i].osuUserId),
						osuUserId: multiScores[i].osuUserId,
						amount: 1,
						matches: [multiScores[i].matchId],
					});
				}
			} else {
				if (multiScores[i].teamType !== 3 && multiScores[i].teamType !== 1) {
					if (parseInt(multiScores[i].gameRawMods) % 2 === 1) {
						multiScores[i].gameRawMods = parseInt(multiScores[i].gameRawMods) - 1;
					}
					if (parseInt(multiScores[i].rawMods) % 2 === 1) {
						multiScores[i].rawMods = parseInt(multiScores[i].rawMods) - 1;
					}

					let banchoScore = await multiToBanchoScore(multiScores[i], interaction.client);

					if (banchoScore.pp && parseFloat(banchoScore.pp) < 2000 && parseFloat(banchoScore.pp)) {
						tourneyPPPlays.push(banchoScore);
					}
				}
			}

			if (matchMakingAcronyms.includes(multiScores[i].acronym)) {
				continue;
			}

			let inMonths = new Date(multiScores[i].matchStartDate);
			inMonths.setMonth(inMonths.getMonth() + 3);

			let tourneyEntry = tourneysPlayed.find(tourney => tourney.acronym.toLowerCase() === multiScores[i].matchName.replace(/:.*/gm, '').replace(/ (GF|F|SF|QF|RO16|RO32|RO64) \d+/gm, '').replace(/ GS\d+/gm, '').toLowerCase() && tourney.date < inMonths);

			if (!tourneyEntry) {
				tourneysPlayed.push({ acronym: multiScores[i].matchName.replace(/:.*/gm, '').replace(/ (GF|F|SF|QF|RO16|RO32|RO64) \d+/gm, '').replace(/ GS\d+/gm, ''), date: multiScores[i].matchStartDate });
			}
		}

		mostPlayedWith.sort((a, b) => b.amount - a.amount);

		tourneyPPPlays.sort((a, b) => parseFloat(b.pp) - parseFloat(a.pp));

		// Get the user's duel ratings
		let duelRating = await getUserDuelStarRating({ osuUserId: osuUser.osuUserId, client: interaction.client, date: new Date(`${year}-12-31 23:59:59.999 UTC`) });

		let oldDuelRating = await getUserDuelStarRating({ osuUserId: osuUser.osuUserId, client: interaction.client, date: new Date(`${year - 1}-12-31 23:59:59.999 UTC`) });

		// Draw the image
		const canvasWidth = 1000;
		const canvasHeight = 500;

		Canvas.GlobalFonts.registerFromPath('./other/Comfortaa-Bold.ttf', 'comfortaa');
		Canvas.GlobalFonts.registerFromPath('./other/arial unicode ms.otf', 'arial');

		//Create Canvas
		const canvas = Canvas.createCanvas(canvasWidth, canvasHeight);

		//Get context and load the image
		const ctx = canvas.getContext('2d');
		const background = await Canvas.loadImage('./other/osu-background.png');

		for (let i = 0; i < canvas.height / background.height; i++) {
			for (let j = 0; j < canvas.width / background.width; j++) {
				ctx.drawImage(background, j * background.width, i * background.height, background.width, background.height);
			}
		}

		let duelLeague = getOsuDuelLeague(duelRating.total);

		let leagueImage = await Canvas.loadImage(`./other/borders/${duelLeague.imageName.replace(/_[1-3]/gm, '')}.png`);

		ctx.drawImage(leagueImage, 0, 0, 1000, 500);

		// Write the title of the player
		ctx.font = '35px comfortaa, arial';
		ctx.fillStyle = '#ffffff';
		ctx.textAlign = 'center';
		ctx.fillText(`${year} osu! wrapped for ${osuUser.osuName}`, 475, 40);

		let lineLength = ctx.measureText(`${year} osu! wrapped for ${osuUser.osuName}`).width;

		// Draw an underline
		ctx.beginPath();
		ctx.lineWidth = 2;
		ctx.strokeStyle = '#ffffff';
		ctx.moveTo(475 - lineLength / 2, 47);
		ctx.lineTo(475 + lineLength / 2, 47);
		ctx.stroke();

		// Write the title of the player
		ctx.font = '22px comfortaa, arial';
		ctx.fillStyle = '#ffffff';
		ctx.textAlign = 'left';
		ctx.fillText(`Played tournaments: ${tourneysPlayed.length}`, 50, 90);

		ctx.fillText(`Played matches: ${multiMatches.length}`, 50, 115);
		ctx.font = '18px comfortaa, arial';
		ctx.fillText(`Won: ${matchesWon} / Lost: ${matchesLost}`, 75, 140);

		let referees = await DBOsuMultiMatches.findAll({
			attributes: ['referee', [Sequelize.fn('COUNT', Sequelize.col('referee')), 'amount']],
			where: {
				tourneyMatch: true,
				matchId: {
					[Op.in]: multiMatches.map(match => match.matchId),
				},
				referee: {
					[Op.not]: null,
				},
			},
			group: ['referee'],
			order: [[Sequelize.fn('COUNT', Sequelize.col('referee')), 'DESC']],
		});

		ctx.font = '22px comfortaa, arial';
		ctx.fillText('Most common referees:', 50, 175);
		ctx.font = '16px comfortaa, arial';
		for (let i = 0; i < Math.min(5, referees.length); i++) {
			const refereeUsername = await getOsuPlayerName(referees[i].referee);

			ctx.fillText(`#${i + 1} ${refereeUsername} (${referees[i].dataValues.amount} times)`, 75, 200 + i * 20);
		}

		if (isNaN(duelRating.total) || duelRating.total === null) {
			duelRating.total = 0;
		}

		if (isNaN(oldDuelRating.total) || oldDuelRating.total === null) {
			oldDuelRating.total = 0;
		}

		if (isNaN(duelRating.noMod) || duelRating.noMod === null) {
			duelRating.noMod = 0;
		}

		if (isNaN(oldDuelRating.noMod) || oldDuelRating.noMod === null) {
			oldDuelRating.noMod = 0;
		}

		if (isNaN(duelRating.hidden) || duelRating.hidden === null) {
			duelRating.hidden = 0;
		}

		if (isNaN(oldDuelRating.hidden) || oldDuelRating.hidden === null) {
			oldDuelRating.hidden = 0;
		}

		if (isNaN(duelRating.hardRock) || duelRating.hardRock === null) {
			duelRating.hardRock = 0;
		}

		if (isNaN(oldDuelRating.hardRock) || oldDuelRating.hardRock === null) {
			oldDuelRating.hardRock = 0;
		}

		if (isNaN(duelRating.doubleTime) || duelRating.doubleTime === null) {
			duelRating.doubleTime = 0;
		}

		if (isNaN(oldDuelRating.doubleTime) || oldDuelRating.doubleTime === null) {
			oldDuelRating.doubleTime = 0;
		}

		if (isNaN(duelRating.freeMod) || duelRating.freeMod === null) {
			duelRating.freeMod = 0;
		}

		if (isNaN(oldDuelRating.freeMod) || oldDuelRating.freeMod === null) {
			oldDuelRating.freeMod = 0;
		}

		ctx.font = '22px comfortaa, arial';
		ctx.textAlign = 'left';
		ctx.fillText('Duel Rating changes:', 50, 325);
		ctx.font = '16px comfortaa, arial';
		ctx.textAlign = 'right';
		ctx.fillText('Total: ', 106, 350);
		ctx.fillText(oldDuelRating.total.toFixed(3), 150, 350);
		ctx.fillText('→', 172, 350);
		ctx.fillText(duelRating.total.toFixed(3), 224, 350);
		ctx.fillText('|', 236, 350);
		if (duelRating.total - oldDuelRating.total < 0) {
			ctx.fillText((duelRating.total - oldDuelRating.total).toFixed(3), 295, 350);
		} else {
			ctx.fillText(`+${(duelRating.total - oldDuelRating.total).toFixed(3)}`, 295, 350);
		}

		ctx.fillText('NM: ', 106, 370);
		ctx.fillText(oldDuelRating.noMod.toFixed(3), 150, 370);
		ctx.fillText('→', 172, 370);
		ctx.fillText(duelRating.noMod.toFixed(3), 224, 370);
		ctx.fillText('|', 236, 370);
		if (duelRating.noMod - oldDuelRating.noMod < 0) {
			ctx.fillText((duelRating.noMod - oldDuelRating.noMod).toFixed(3), 295, 370);
		} else {
			ctx.fillText(`+${(duelRating.noMod - oldDuelRating.noMod).toFixed(3)}`, 295, 370);
		}

		ctx.fillText('HD: ', 106, 390);
		ctx.fillText(oldDuelRating.hidden.toFixed(3), 150, 390);
		ctx.fillText('→', 172, 390);
		ctx.fillText(duelRating.hidden.toFixed(3), 224, 390);
		ctx.fillText('|', 236, 390);
		if (duelRating.hidden - oldDuelRating.hidden < 0) {
			ctx.fillText((duelRating.hidden - oldDuelRating.hidden).toFixed(3), 295, 390);
		} else {
			ctx.fillText(`+${(duelRating.hidden - oldDuelRating.hidden).toFixed(3)}`, 295, 390);
		}

		ctx.fillText('HR: ', 106, 410);
		ctx.fillText(oldDuelRating.hardRock.toFixed(3), 150, 410);
		ctx.fillText('→', 172, 410);
		ctx.fillText(duelRating.hardRock.toFixed(3), 224, 410);
		ctx.fillText('|', 236, 410);
		if (duelRating.hardRock - oldDuelRating.hardRock < 0) {
			ctx.fillText((duelRating.hardRock - oldDuelRating.hardRock).toFixed(3), 295, 410);
		} else {
			ctx.fillText(`+${(duelRating.hardRock - oldDuelRating.hardRock).toFixed(3)}`, 295, 410);
		}

		ctx.fillText('DT: ', 106, 430);
		ctx.fillText(oldDuelRating.doubleTime.toFixed(3), 150, 430);
		ctx.fillText('→', 172, 430);
		ctx.fillText(duelRating.doubleTime.toFixed(3), 224, 430);
		ctx.fillText('|', 236, 430);
		if (duelRating.doubleTime - oldDuelRating.doubleTime < 0) {
			ctx.fillText((duelRating.doubleTime - oldDuelRating.doubleTime).toFixed(3), 295, 430);
		} else {
			ctx.fillText(`+${(duelRating.doubleTime - oldDuelRating.doubleTime).toFixed(3)}`, 295, 430);
		}

		ctx.fillText('FM: ', 106, 450);
		ctx.fillText(oldDuelRating.freeMod.toFixed(3), 150, 450);
		ctx.fillText('→', 172, 450);
		ctx.fillText(duelRating.freeMod.toFixed(3), 224, 450);
		ctx.fillText('|', 236, 450);
		if (duelRating.freeMod - oldDuelRating.freeMod < 0) {
			ctx.fillText((duelRating.freeMod - oldDuelRating.freeMod).toFixed(3), 295, 450);
		} else {
			ctx.fillText(`+${(duelRating.freeMod - oldDuelRating.freeMod).toFixed(3)}`, 295, 450);
		}

		ctx.textAlign = 'center';
		ctx.font = '22px comfortaa, arial';
		ctx.fillText(`Played maps: ${gamesChecked.length}`, 800, 85);
		ctx.font = '18px comfortaa, arial';
		ctx.fillText(`Won: ${gamesWon} / Lost: ${gamesLost}`, 800, 110);

		ctx.font = '22px comfortaa, arial';
		ctx.fillText(`Played with ${mostPlayedWith.length} players:`, 800, 145);
		ctx.font = '16px comfortaa, arial';
		for (let i = 0; i < Math.min(5, mostPlayedWith.length); i++) {
			ctx.fillText(`#${i + 1} ${mostPlayedWith[i].osuName} (${mostPlayedWith[i].amount} times)`, 800, 170 + i * 20);
		}

		ctx.textAlign = 'left';
		ctx.font = '22px comfortaa, arial';
		ctx.fillText(`Top ${Math.min(10, tourneyPPPlays.length)} tournament pp plays:`, 635, 290);
		ctx.font = '11px comfortaa, arial';

		let dbBeatmaps = await DBOsuBeatmaps.findAll({
			attributes: [
				'id',
				'beatmapId',
				'beatmapsetId',
				'approvalStatus',
				'mods',
				[Sequelize.col('updatedat'), 'updatedAt'],
				'starRating',
				'maxCombo',
				'mode',
				'title',
				'artist',
				'difficulty',
			],
			where: {
				beatmapId: {
					[Op.in]: tourneyPPPlays.map(score => score.beatmapId.toString())
				},
			}
		});

		for (let i = 0; i < Math.min(10, tourneyPPPlays.length); i++) {
			let dbBeatmap = dbBeatmaps.find(beatmap => beatmap.beatmapId == tourneyPPPlays[i].beatmapId);

			tourneyPPPlays[i].beatmap = await getOsuBeatmap({ beatmapId: tourneyPPPlays[i].beatmapId, beatmap: dbBeatmap });

			let title = 'Unavailable';
			let artist = 'Unavailable';
			let difficulty = 'Unavailable';
			if (tourneyPPPlays[i].beatmap) {
				title = tourneyPPPlays[i].beatmap.title;
				artist = tourneyPPPlays[i].beatmap.artist;
				difficulty = tourneyPPPlays[i].beatmap.difficulty;
			}
			let mapString = `#${i + 1} ${parseFloat(tourneyPPPlays[i].pp).toFixed(0)}pp | ${artist} - ${title} [${difficulty}]`;
			let cut = false;
			while (ctx.measureText(mapString).width > 340) {
				cut = true;
				mapString = mapString.slice(0, mapString.length - 1);
			}
			if (cut) {
				mapString += '...';
			}

			ctx.fillText(mapString, 635, 308 + i * 16);
		}

		// Write the title of the player
		ctx.font = '16px comfortaa, arial';
		ctx.fillStyle = '#ffffff';
		ctx.textAlign = 'left';
		let today = new Date().toLocaleDateString();
		ctx.fillText(`Made by Elitebotix on ${today}`, 10, canvas.height - 10);

		//Get a circle in the middle for inserting the player avatar
		ctx.beginPath();
		ctx.arc(475, canvas.height / 2, canvas.height / 4, 0, Math.PI * 2, true);
		ctx.closePath();
		ctx.clip();

		//Draw a shape onto the main canvas in the middle 
		const avatar = await getAvatar(osuUser.osuUserId, interaction.client);
		ctx.drawImage(avatar, 475 - canvas.height / 4, canvas.height / 4, canvas.height / 2, canvas.height / 2);

		// Save the image locally
		const buffer = canvas.toBuffer('image/png');

		//Check if the folder exists and create it if necessary
		if (!fs.existsSync('./wrappedcards')) {
			fs.mkdirSync('./wrappedcards');
		}

		if (!fs.existsSync(`./wrappedcards/${year}`)) {
			fs.mkdirSync(`./wrappedcards/${year}`);
		}

		fs.writeFileSync(`./wrappedcards/${year}/${osuUser.osuUserId}.png`, buffer);

		//Create as an attachment
		const files = [new Discord.AttachmentBuilder(canvas.toBuffer('image/png'), { name: `osu-wrapped-${osuUser.osuUserId}-${year}.png` })];

		try {
			await interaction.editReply({ content: ' ', files: files });
		} catch (error) {
			if (error.message === 'Invalid Webhook Token') {
				await interaction.channel.send({ content: ' ', files: files });
			} else if (error.message !== 'Unknown Message') {
				throw error;
			}
		}
	},
};