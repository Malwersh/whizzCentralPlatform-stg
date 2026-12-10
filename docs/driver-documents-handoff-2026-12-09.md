# تسليم تحديث وثائق السائق

## ستيجنج

- تطبيق السائق من [staging-source-review](https://github.com/Malwersh/whizzDrivers-stg/tree/staging-source-review) ضمن [طلب الدمج ٦](https://github.com/Malwersh/whizzDrivers-stg/pull/6).
- المنصة المركزية من [staging-source-review](https://github.com/Malwersh/whizzCentralPlatform-stg/tree/staging-source-review) ضمن [طلب الدمج ٥](https://github.com/Malwersh/whizzCentralPlatform-stg/pull/5).

يمكن اختبار الفروع مباشرة بعد الجلب. بعد دمج طلبات ستيجنج، اسحب `staging-main` في المستودعين.

## الإنتاج والمتاجر

- تطبيق السائق من [production-release-candidate-7](https://github.com/Malwersh/whizzDrivers-stg/tree/production-release-candidate-7)، الالتزام `ccb39c75316f88a29f962f884bdf47f59450f13b`. المرشح مبني فوق مرشح الإنتاج ٦.
- مصدر المنصة وخدمات الإنتاج من [production-driver-documents-dec9](https://github.com/Malwersh/whizzCentralPlatform-stg/tree/production-driver-documents-dec9). نُشرت خدمات مراجعة الوثائق والملف والأهلية، وعامل الإشعارات والجدولة، ولوحة الإدارة حتى المهمة ١٣٠.

نفّذ في مستودع السائق، بعد ضبط أرقام بناء أعلى من الأرقام المرفوعة إلى كل متجر وإعدادات التوقيع المعتمدة:

```sh
git fetch origin production-release-candidate-7
git checkout --detach ccb39c75316f88a29f962f884bdf47f59450f13b
cd frontend
flutter pub get
flutter build ipa --release --dart-define=ENVIRONMENT=production --build-number="$IOS_BUILD_NUMBER"
flutter build appbundle --release --dart-define=ENVIRONMENT=production --build-number="$ANDROID_BUILD_NUMBER"
```

استخدم سجل iOS الرسمي `com.wiz.wizdriverapp` وتحقق من استحقاق `aps-environment=production` في حزمة المتجر. اختبر النسخة عبر TestFlight وPlay Internal قبل طرحها.

افتح حسابًا تحت المراجعة وتحقق من الرئيسية، وإعادة رفع الإجازة، والتقاط السيلفي، وشرح سبب منع زر «انطلق». تحقّق من وصول إشعارات اعتماد الوثيقة والتصحيح واعتماد الحساب على بناء المتجر.

## التحديثات السابقة

تظل خطوات سحب وبناء الزبون والتاجر والإصدارات السابقة في [تسليم تحديثات ٩ ديسمبر](release-handoff-2026-12-09.md). مراجع المتاجر في ذلك الملف هي مرشح الزبون ٨ ومرشح التاجر ١٣. خطوات السائق أعلاه تخص هذه الدفعة.
