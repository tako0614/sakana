// The host imports archive and XP singletons before the test builds its PolityStorage.
process.env.ARCHIVE_DB_PATH = ':memory:';
process.env.DATABASE_PATH = ':memory:';
process.env.POLITY_DB_PATH = ':memory:';
