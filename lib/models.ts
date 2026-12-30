// Written by scripts/update-models.mjs; do not edit.

/** A gzipped file of the model repository. */
export interface RemoteFile {
  file: string;
  /** Of the gzipped file. */
  sha256: string;
  /** Bytes to download. */
  size: number;
  /** Bytes once unpacked. */
  unpacked: number;
}

export interface Pack extends RemoteFile {
  /** The codes the model itself uses. */
  languages: readonly string[];
}

export const REPO = "TelegramMessenger/TinyASR";
export const REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";

export const VAD: RemoteFile = {
  file: "silero_vad.onnx.gz",
  sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  size: 1936861,
  unpacked: 2204103,
};

export const PARAGRAPHS: RemoteFile = {
  file: "tinypar.tpar.gz",
  sha256: "cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50",
  size: 714826,
  unpacked: 809036,
};

export const DETECTOR: RemoteFile = {
  file: "tinylid.bin.gz",
  sha256: "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876",
  size: 3877996,
  unpacked: 4443098,
};

/** The first one with a language is the best for it. */
export const PACKS: readonly Pack[] = [
  {
    file: "en-ru-uk.tzf.gz",
    sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
    size: 33400935,
    unpacked: 38257705,
    languages: ["en", "ru", "uk"],
  },
  {
    file: "am.tzf.gz",
    sha256: "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827",
    size: 36730123,
    unpacked: 41182851,
    languages: ["am"],
  },
  {
    file: "be.tzf.gz",
    sha256: "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744",
    size: 36771925,
    unpacked: 41182431,
    languages: ["be"],
  },
  {
    file: "bn.tzf.gz",
    sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791",
    size: 35834382,
    unpacked: 40115488,
    languages: ["bn"],
  },
  {
    file: "el.tzf.gz",
    sha256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361",
    size: 35845004,
    unpacked: 40113843,
    languages: ["el"],
  },
  {
    file: "fa.tzf.gz",
    sha256: "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f",
    size: 35815690,
    unpacked: 40114515,
    languages: ["fa"],
  },
  {
    file: "he.tzf.gz",
    sha256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365",
    size: 37799563,
    unpacked: 42249722,
    languages: ["he"],
  },
  {
    file: "ko.tzf.gz",
    sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
    size: 37771646,
    unpacked: 42241406,
    languages: ["ko"],
  },
  {
    file: "mn.tzf.gz",
    sha256: "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295",
    size: 36715471,
    unpacked: 41184009,
    languages: ["mn"],
  },
  {
    file: "my.tzf.gz",
    sha256: "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce",
    size: 35838550,
    unpacked: 40117529,
    languages: ["my"],
  },
  {
    file: "tg.tzf.gz",
    sha256: "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69",
    size: 36742394,
    unpacked: 41182427,
    languages: ["tg"],
  },
  {
    file: "tk.tzf.gz",
    sha256: "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967",
    size: 36778359,
    unpacked: 41178490,
    languages: ["tk"],
  },
  {
    file: "vi.tzf.gz",
    sha256: "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe",
    size: 36794068,
    unpacked: 41179177,
    languages: ["vi"],
  },
  {
    file: "yue.tzf.gz",
    sha256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
    size: 39728127,
    unpacked: 44359429,
    languages: ["yue"],
  },
  {
    file: "en-fa.tzf.gz",
    sha256: "026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411",
    size: 30111631,
    unpacked: 34619127,
    languages: ["en", "fa"],
  },
  {
    file: "en-km.tzf.gz",
    sha256: "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590",
    size: 30127841,
    unpacked: 34618350,
    languages: ["en", "km"],
  },
  {
    file: "fr-de.tzf.gz",
    sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
    size: 32274593,
    unpacked: 37013290,
    languages: ["fr", "de"],
  },
  {
    file: "id-ms.tzf.gz",
    sha256: "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac",
    size: 31307736,
    unpacked: 37020915,
    languages: ["id", "ms"],
  },
  {
    file: "ka-hy.tzf.gz",
    sha256: "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b",
    size: 36813389,
    unpacked: 41183471,
    languages: ["ka", "hy"],
  },
  {
    file: "kk-ky.tzf.gz",
    sha256: "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12",
    size: 37766858,
    unpacked: 42249763,
    languages: ["kk", "ky"],
  },
  {
    file: "ku.tzf.gz",
    sha256: "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8",
    size: 36787158,
    unpacked: 41178347,
    languages: ["ku-Kurmanji", "ku-Sorani"],
  },
  {
    file: "lt-lv.tzf.gz",
    sha256: "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991",
    size: 36807639,
    unpacked: 41175992,
    languages: ["lt", "lv"],
  },
  {
    file: "ro-sq.tzf.gz",
    sha256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91",
    size: 36809390,
    unpacked: 41175750,
    languages: ["ro", "sq"],
  },
  {
    file: "th-lo.tzf.gz",
    sha256: "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8",
    size: 36804870,
    unpacked: 41183271,
    languages: ["th", "lo"],
  },
  {
    file: "tr-az.tzf.gz",
    sha256: "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78",
    size: 31313496,
    unpacked: 37020527,
    languages: ["tr", "az"],
  },
  {
    file: "tt-ba.tzf.gz",
    sha256: "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052",
    size: 37754681,
    unpacked: 42248672,
    languages: ["tt", "ba"],
  },
  {
    file: "zh.tzf.gz",
    sha256: "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
    size: 37248428,
    unpacked: 49852403,
    languages: ["zh-Hans", "zh-Hant"],
  },
  {
    file: "hu-fi-et.tzf.gz",
    sha256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
    size: 37774766,
    unpacked: 42240304,
    languages: ["hu", "fi", "et"],
  },
  {
    file: "ja.tzf.gz",
    sha256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7",
    size: 38764152,
    unpacked: 43302166,
    languages: ["ja", "ja-Hira", "ja-Kana"],
  },
  {
    file: "pl-cs-sk.tzf.gz",
    sha256: "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd",
    size: 31813763,
    unpacked: 39697123,
    languages: ["pl", "cs", "sk"],
  },
  {
    file: "en-es-it-pt.tzf.gz",
    sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
    size: 32201841,
    unpacked: 36923569,
    languages: ["en", "es", "it", "pt"],
  },
  {
    file: "ta-te-kn-ml.tzf.gz",
    sha256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
    size: 38749394,
    unpacked: 43324246,
    languages: ["ta", "te", "kn", "ml"],
  },
  {
    file: "uz.tzf.gz",
    sha256: "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546",
    size: 34192838,
    unpacked: 39151265,
    languages: ["en", "uz-Latn", "uz-Latin-Russian", "uz-Cyrl"],
  },
  {
    file: "hi-mr-ur.tzf.gz",
    sha256: "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed",
    size: 31845582,
    unpacked: 42916681,
    languages: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
  },
  {
    file: "gu-bn-pa-si-or-as.tzf.gz",
    sha256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
    size: 38290793,
    unpacked: 42788832,
    languages: ["gu", "bn", "pa", "si", "or", "as"],
  },
  {
    file: "bg-sr-hr-bs-sl-mk.tzf.gz",
    sha256: "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189",
    size: 36792910,
    unpacked: 41178617,
    languages: ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
  },
  {
    file: "nl-sv-no-da-is-af.tzf.gz",
    sha256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
    size: 38278216,
    unpacked: 42774575,
    languages: ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
  },
  {
    file: "ar.tzf.gz",
    sha256: "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3",
    size: 31288180,
    unpacked: 47732701,
    languages: ["ar", "ar-EG", "ar-Levantine", "ar-Gulf", "ar-IQ", "ar-MA", "ar-DZ", "ar-TN", "ar-LY", "ar-SD", "ar-YE", "ar-MR"],
  },
];
