// RB-UI1: точка входа переключена на Expo Router (TB-8, решение владельца
// 2026-12-29). Маршруты — src/app/* (file-based routing, SDK 58 docs).
// expo-router/entry регистрирует корневой компонент и контейнер навигации;
// статус-экран Stage 4.1 §6.7 перенесён в маршрут src/app/status.tsx.
import 'expo-router/entry';