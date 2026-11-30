import firebaseRules from "@firebase/eslint-plugin-security-rules";

export default [
  {
    ignores: ["dist/**/*"],
  },
  firebaseRules.configs["flat/recommended"],
];
