# تسليم تحديثات الزبون والتاجر والمنصة المركزية

٩ ديسمبر ٢٠٢٦

## ستيجنج

راجع واعتمد طلبات الدمج أدناه إلى `staging-main`. يمكن اختبار مصدر التسليم فورًا من فرع `staging-source-review` في كل مستودع.

- تطبيق الزبون عند `41aba4a`. [طلب الدمج ٥](https://github.com/Malwersh/wizzuser-stg/pull/5)
- تطبيق التاجر عند `afa0b3a`. [طلب الدمج ٩](https://github.com/Malwersh/whizzMerchants-stg/pull/9)
- كود المنصة المركزية عند `c426458`، وتعليمات التسليم في آخر مراجعة على الفرع. [طلب الدمج ٥](https://github.com/Malwersh/whizzCentralPlatform-stg/pull/5)

بعد الدمج، نفّذ في كل مستودع:

```sh
git fetch origin staging-main
git switch staging-main
git pull --ff-only origin staging-main
```

## بناء تطبيق الزبون للمتاجر

من مستودع `Malwersh/wizzuser-stg`، استخدم مرشح الإنتاج ٨. جهّز إعدادات الخرائط والتوقيع المعتمدة كما في الإصدار السابق.

```sh
git fetch origin production-release-candidate-8
git switch --detach 123f4ac2805946256d2fa4b511917b5e478a49bb
cd frontend
flutter pub get
flutter build ipa --release --dart-define-from-file=config/production-storefront.json --build-number="${IOS_BUILD_NUMBER:?Set the customer iOS build number}"
flutter build appbundle --release --dart-define-from-file=config/production-storefront.json --build-number="${ANDROID_BUILD_NUMBER:?Set the customer Android build number}"
```

سجل App Store Connect هو `com.wiz.wizuserapp`، وسجل Google Play هو `com.wiz.userapp`. [مرجع إصدار الزبون](https://github.com/Malwersh/wizzuser-stg/commit/123f4ac2805946256d2fa4b511917b5e478a49bb)

## بناء تطبيق التاجر للمتاجر

من مستودع `Malwersh/whizzMerchants-stg`، استخدم مرشح الإنتاج ١٣. جهّز مفتاح الخرائط المعتمد في ملف `frontend/.env` المحلي وإعدادات التوقيع للمنصتين.

```sh
git fetch origin production-release-candidate-13
git switch --detach e83ed581bec190ab1fb4bd89b065e1ffa6b3f644
cd frontend
flutter pub get
flutter build ipa --release --dart-define=ENVIRONMENT=production --build-number="${IOS_BUILD_NUMBER:?Set the merchant iOS build number}"
flutter build appbundle --release --dart-define=ENVIRONMENT=production --build-number="${ANDROID_BUILD_NUMBER:?Set the merchant Android build number}"
```

سجل App Store Connect هو `com.whizz.merchants`، وسجل Google Play هو `com.whizz.merchant`. [مرجع إصدار التاجر](https://github.com/Malwersh/whizzMerchants-stg/commit/e83ed581bec190ab1fb4bd89b065e1ffa6b3f644)

اضبط رقم كل بناء أعلى من آخر بناء مرفوع للتطبيق المعني. استخدم رقم الإصدار التسويقي المعتمد عند البناء. ارفع الحزمة من `build/ios/ipa/` إلى TestFlight، وحزمة Android من `build/app/outputs/bundle/release/app-release.aab` إلى الاختبار الداخلي.

## ما يشمله التحديث

- **الزبون** عرض الأسعار والكميات بالأرقام العربية مع أرقام الطلبات بالصيغة الإنجليزية، وإغلاق لوحة المفاتيح عند النقر خارج الحقل، وتحسين البحث في خريطة الاستكشاف، وبدء اختيار العنوان عند موقع الجهاز عند توفره. اختيار منطقة محددة يوجّه الخريطة إليها.
- **التاجر** تحسين إدخال كميات الإضافات وتصميم نموذج المنتج، وإظهار الحجم وكميات الخيارات بخط أوضح في بطاقة الطلب، وإظهار تأكيد الإلغاء في لوحة سفلية، وتحديث قائمة الطلبات بصمت بعد اكتمال الإلغاء، وتحسين فتح موقع الفرع. يبدأ مرشح المتاجر من مسار الإنتاج المعتمد لجلب الطلبات والأرشيف.
- **الخدمات** حفظ أسماء الأحجام والإضافات وكمياتها من بيانات المنتج، ومنطق منع إلغاء الزبون بعد بدء التحضير، وإظهار رقم السائق في التتبع بعد تعيينه. يشمل المصدر معالجة أهلية الفروع المجاورة وفق سياسة التغطية المنشورة.
- **المنصة** فحص موضع نقطة في محرر حدود المناطق ومراجعة خيارات التغطية. لا يتطلب التسليم نقل بيانات المناطق بين البيئتين.

## التحقق قبل الرفع

- أنشئ طلبًا جديدًا من ستيجنج بحجم وسط وإضافة مكرّرة. تأكد من الاسم والكمية والسعر في التتبع وبطاقة المطعم. يظهر اسم الحجم في الطلبات التي حُفظ فيها الاسم.
- راجع تأكيد الرفض من البطاقة وتحديث القائمة دون شريط «تم إلغاء الطلب»، واختبر اختفاء إلغاء الزبون بعد بدء التحضير، واتصال الهاتف عند النقر على رقم السائق بعد تعيينه.
- افحص الأرقام العربية في السلة والدفع والتتبع وبطاقة الطلب، وتحقق من صيغة رقم الطلب الإنجليزية. جرّب كتابة اسم مطعم مؤهل بصيغ عربية مختلفة، وافتح الخريطة مع تفعيل إذن موقع الجهاز.
- تأكد من ظهور المطاعم المؤهلة على جانبي حدود منطقتين وفق سياسة التغطية المعتمدة وحدّي مسافة الطريق والوقت.

نجح ٣٤ اختبار Flutter للزبون و١٥ للتاجر لكل إعداد، و٢٢ اختبارًا لخدمات الزبون و٢٣ لتسعير الخيارات. نجحت أيضًا أربعة اختبارات للإلغاء والتنبيهات في كل إعداد للتاجر بعد إزالة الشريط. نُشر إصلاح ملخص الحجم في خادم ستيجنج وتحققت الحزمة المنشورة، وكان الإصلاح موجودًا مسبقًا في خادم الإنتاج. هذه مراجع مصدر للبناء، والحزم الموقّعة ورفعها إلى المتاجر ضمن خطوات التسليم.
